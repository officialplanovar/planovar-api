import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DevicePlatform, FavouriteType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { SetPreferencesDto } from './dto/set-preferences.dto';

@Injectable()
export class UsersService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async getMe(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        emailVerified: true,
        image: true,
        role: true,
        phone: true,
        firstName: true,
        lastName: true,
        createdAt: true,
        isActive: true,
        deletedAt: true,
        notificationPrefs: true,
        // Presence lets the apps enforce role separation (client vs vendor)
        // and resume onboarding at the right step.
        vendorProfile: {
          select: { id: true, subscriptionTier: true, kycStatus: true },
        },
        clientProfile: {
          select: {
            id: true,
            onboardingComplete: true,
            preferredCountry: {
              select: { id: true, name: true, code: true, dialCode: true, flagEmoji: true },
            },
            preferredCity: {
              select: { id: true, name: true, state: true, latitude: true, longitude: true },
            },
            categoryPrefs: {
              select: {
                category: {
                  select: { id: true, name: true, slug: true, iconUrl: true, imageUrl: true },
                },
              },
            },
          },
        },
      },
    });

    if (!user) throw new NotFoundException('User not found');
    // Auto-reactivate a deactivated (but not deleted) account on return — the
    // pause ends when the user signs back in.
    if (!user.isActive && user.deletedAt == null) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { isActive: true },
      });
      user.isActive = true;
    }
    // OAuth-only users (Sign in with Apple / Google) have no email+password
    // credential. The apps read this to skip the "create password" onboarding
    // step for them, which App Store Review Guideline 4 (Sign in with Apple)
    // forbids requiring.
    const credential = await this.prisma.account.findFirst({
      where: { userId, providerId: 'credential', NOT: { password: null } },
      select: { id: true },
    });
    return { ...user, hasPassword: credential !== null };
  }

  /**
   * Replace the user's notification preferences (a free-form JSON blob owned by
   * the apps, e.g. { channel, messages, orders, payments, ... }).
   */
  async updateNotificationPrefs(userId: string, prefs: Record<string, unknown>) {
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { notificationPrefs: prefs as Prisma.InputJsonValue },
      select: { notificationPrefs: true },
    });
    return user.notificationPrefs ?? {};
  }

  /**
   * Reversible account pause: deactivate and sign the user out everywhere. The
   * account is reactivated automatically the next time they sign in (getMe).
   */
  async deactivateMe(userId: string) {
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { isActive: false },
      }),
      this.prisma.session.deleteMany({ where: { userId } }),
    ]);
    return { deactivated: true };
  }

  async updateMe(userId: string, dto: UpdateProfileDto) {
    const { preferredCountryId, preferredCityId, firstName, lastName, phone, dateOfBirth, ...rest } = dto;

    await this.prisma.$transaction(async (tx) => {
      // Update core user fields
      await tx.user.update({
        where: { id: userId },
        data: { firstName, lastName, phone, dateOfBirth },
      });

      // Upsert client profile with location preference
      const profile = await tx.clientProfile.upsert({
        where: { userId },
        create: { userId, preferredCountryId, preferredCityId },
        update: { preferredCountryId, preferredCityId },
      });

      // Essential onboarding = a location is set. Mark it complete so the
      // client app stops routing the user back into onboarding (the category-
      // preferences step, which also sets this, is skipped in the social-login
      // onboarding flow).
      if (profile.preferredCityId && !profile.onboardingComplete) {
        await tx.clientProfile.update({
          where: { id: profile.id },
          data: { onboardingComplete: true },
        });
      }
    });

    return this.getMe(userId);
  }

  /**
   * NDPA-compliant account deletion: anonymize the user's personal data and
   * deactivate the account, but retain (now-anonymized) transactional records
   * (bookings, payments, payouts) for financial and audit integrity. All
   * sessions are revoked so any active token is invalidated immediately.
   */
  async deleteMe(userId: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          name: 'Deleted User',
          email: `deleted+${userId}@deleted.planovar`,
          phone: null,
          image: null,
          firstName: null,
          lastName: null,
          dateOfBirth: null,
          isActive: false,
          deletedAt: new Date(),
        },
      });
      // Scrub vendor-profile PII if this was a vendor account.
      await tx.vendorProfile.updateMany({
        where: { userId },
        data: {
          businessName: 'Deleted Vendor',
          description: null,
          logoUrl: null,
          coverUrl: null,
          portfolioUrls: [],
          phone: null,
          email: null,
        },
      });
      // Revoke all sessions — the account is now signed out everywhere.
      await tx.session.deleteMany({ where: { userId } });
    });
    return { deleted: true };
  }

  async setPreferences(userId: string, dto: SetPreferencesDto) {
    // Verify all categoryIds exist
    const found = await this.prisma.category.findMany({
      where: { id: { in: dto.categoryIds }, isActive: true },
      select: { id: true },
    });

    if (found.length !== dto.categoryIds.length) {
      throw new BadRequestException('One or more category IDs are invalid');
    }

    // Upsert client profile first (in case it doesn't exist yet)
    const profile = await this.prisma.clientProfile.upsert({
      where: { userId },
      create: { userId },
      update: {},
    });

    // Replace all preferences atomically
    await this.prisma.$transaction([
      this.prisma.userCategoryPreference.deleteMany({
        where: { clientProfileId: profile.id },
      }),
      this.prisma.userCategoryPreference.createMany({
        data: dto.categoryIds.map((categoryId) => ({
          clientProfileId: profile.id,
          categoryId,
        })),
      }),
    ]);

    // Mark onboarding complete if location is also set
    if (profile.preferredCityId) {
      await this.prisma.clientProfile.update({
        where: { id: profile.id },
        data: { onboardingComplete: true },
      });
    }

    return this.getMe(userId);
  }

  async completeOnboarding(userId: string) {
    await this.prisma.clientProfile.upsert({
      where: { userId },
      create: { userId, onboardingComplete: true },
      update: { onboardingComplete: true },
    });
    return this.getMe(userId);
  }

  // ─── Device push tokens ───────────────────────────────────────────────────

  async registerDeviceToken(userId: string, token: string, platform: string) {
    const devicePlatform = platform as DevicePlatform;
    await this.prisma.devicePushToken.upsert({
      where: { token },
      create: { userId, token, platform: devicePlatform },
      update: { userId, platform: devicePlatform },
    });
    return { registered: true };
  }

  async removeDeviceToken(userId: string, token: string) {
    await this.prisma.devicePushToken.deleteMany({
      where: { token, userId },
    });
    return { removed: true };
  }

  // ─── Favourites ───────────────────────────────────────────────────────────

  async addFavourite(userId: string, listingId: string) {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
      select: { id: true },
    });
    if (!listing) throw new NotFoundException('Listing not found');

    await this.prisma.favourite.upsert({
      where: {
        userId_type_referenceId: {
          userId,
          type: FavouriteType.LISTING,
          referenceId: listingId,
        },
      },
      create: { userId, type: FavouriteType.LISTING, referenceId: listingId },
      update: {},
    });

    return { favourited: true };
  }

  async removeFavourite(userId: string, listingId: string) {
    await this.prisma.favourite.deleteMany({
      where: { userId, type: FavouriteType.LISTING, referenceId: listingId },
    });
    return { favourited: false };
  }

  // ─── Vendor favourites ──────────────────────────────────────────────────────

  async addVendorFavourite(userId: string, vendorId: string) {
    const vendor = await this.prisma.vendorProfile.findUnique({
      where: { id: vendorId },
      select: { id: true },
    });
    if (!vendor) throw new NotFoundException('Vendor not found');

    await this.prisma.favourite.upsert({
      where: {
        userId_type_referenceId: {
          userId,
          type: FavouriteType.VENDOR,
          referenceId: vendorId,
        },
      },
      create: { userId, type: FavouriteType.VENDOR, referenceId: vendorId },
      update: {},
    });

    return { favourited: true };
  }

  async removeVendorFavourite(userId: string, vendorId: string) {
    await this.prisma.favourite.deleteMany({
      where: { userId, type: FavouriteType.VENDOR, referenceId: vendorId },
    });
    return { favourited: false };
  }

  async listVendorFavourites(userId: string) {
    const favs = await this.prisma.favourite.findMany({
      where: { userId, type: FavouriteType.VENDOR },
      orderBy: { createdAt: 'desc' },
      select: { referenceId: true },
    });
    const ids = favs.map((f) => f.referenceId);
    if (ids.length === 0) return [];

    const vendors = await this.prisma.vendorProfile.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        businessName: true,
        slug: true,
        description: true,
        logoUrl: true,
        coverUrl: true,
        location: true,
        tags: true,
        ratingAvg: true,
        reviewCount: true,
        subscriptionTier: true,
        isVerified: true,
      },
    });
    // Preserve most-recently-favourited order.
    const byId = new Map(vendors.map((v) => [v.id, v]));
    return ids.map((id) => byId.get(id)).filter(Boolean);
  }

  async listFavourites(userId: string) {
    // Listing favourites only. referenceId is polymorphic (no FK), so fetch the
    // listings manually and return them in the { listing } shape the client maps.
    const favs = await this.prisma.favourite.findMany({
      where: { userId, type: FavouriteType.LISTING },
      orderBy: { createdAt: 'desc' },
      select: { referenceId: true },
    });
    const ids = favs.map((f) => f.referenceId);
    if (ids.length === 0) return [];

    const listings = await this.prisma.listing.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        title: true,
        pricingType: true,
        basePrice: true,
        ratingAvg: true,
        reviewCount: true,
        tags: true,
        isActive: true,
        category: { select: { id: true, name: true, slug: true } },
        vendor: {
          select: {
            id: true,
            businessName: true,
            slug: true,
            isVerified: true,
            subscriptionTier: true,
          },
        },
        media: {
          take: 1,
          orderBy: { sortOrder: 'asc' as const },
          select: { id: true, url: true, type: true },
        },
      },
    });
    // Preserve most-recently-favourited order; wrap as { listing } for the client.
    const byId = new Map(listings.map((l) => [l.id, l]));
    return ids
      .map((id) => byId.get(id))
      .filter((l): l is NonNullable<typeof l> => Boolean(l))
      .map((listing) => ({ listing }));
  }
}
