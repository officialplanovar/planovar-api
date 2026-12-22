import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { hashPassword } from 'better-auth/crypto';

/**
 * App Review demo seed (idempotent).
 *
 * Creates a fully populated demo VENDOR account (and a CLIENT counterpart so the
 * vendor has real conversations, bookings and reviews) for Apple / Google store
 * review. Apple Guideline 2.1(a) requires a demo account whose features are
 * reachable WITH pre-populated content — an empty account reads as "unable to
 * access all or part of the app".
 *
 * Safe to run repeatedly: every row is keyed by a stable id / natural key and
 * upserted. It only adds or refreshes the demo rows; it never deletes anything.
 *
 * Run:  DATABASE_URL=<target> npx tsx prisma/seed/demo-review.ts
 * (Run the main `npm run seed` first so categories and subscription plans exist.)
 */

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
const prisma = new PrismaClient({ adapter } as any);

// ─── Credentials (match the App Store Connect / Play review notes) ───────────
const VENDOR_EMAIL = 'review.vendor@planovar.com';
const CLIENT_EMAIL = 'review.client@planovar.com';
const DEMO_PASSWORD = 'Planovar-Review-2026!';

// ─── Stable ids so the whole content graph is idempotent via upsert-by-id ────
const ID = {
  listingPhoto: '11111111-0000-4000-8000-000000000001',
  listingDecor: '11111111-0000-4000-8000-000000000002',
  listingAlbum: '11111111-0000-4000-8000-000000000003',
  subscription: '22222222-0000-4000-8000-000000000001',
  event: '33333333-0000-4000-8000-000000000001',
  bookingDone: '44444444-0000-4000-8000-000000000001', // COMPLETED (has review)
  bookingConfirmed: '44444444-0000-4000-8000-000000000002', // CONFIRMED (upcoming)
  bookingPending: '44444444-0000-4000-8000-000000000003', // PENDING (a request)
  conversation: '55555555-0000-4000-8000-000000000001',
  msgClient1: '66666666-0000-4000-8000-000000000001',
  msgVendor1: '66666666-0000-4000-8000-000000000002',
  msgQuote: '66666666-0000-4000-8000-000000000003',
  msgClient2: '66666666-0000-4000-8000-000000000004',
  quote: '77777777-0000-4000-8000-000000000001',
  quoteLine1: '88888888-0000-4000-8000-000000000001',
  quoteLine2: '88888888-0000-4000-8000-000000000002',
  quoteLine3: '88888888-0000-4000-8000-000000000003',
  review: '99999999-0000-4000-8000-000000000001',
} as const;

const LOCATION = {
  address: '18 Grand Avenue',
  city: 'New York',
  state: 'NY',
  country: 'United States',
  lat: 40.7128,
  lng: -74.006,
};

const now = () => new Date();
const daysFromNow = (d: number) =>
  new Date(Date.now() + d * 24 * 60 * 60 * 1000);

const REVIEW_BODY =
  'Aurora Studios went above and beyond. The styling was elegant, the team was calm and professional all day, and the photos are breathtaking. Could not recommend them more highly.';

/**
 * Ensure a sign-in-able user exists with the documented password.
 *
 * We bypass Better Auth's sign-up endpoint (which can send a verification email
 * and forces role=CLIENT) and write the User + `credential` Account directly,
 * hashing the password with Better Auth's own scrypt hasher so email/password
 * sign-in verifies it exactly as a real sign-up would. Email is marked verified
 * so sign-in works even when REQUIRE_EMAIL_VERIFICATION is on.
 */
async function ensureUser(opts: {
  email: string;
  name: string;
  firstName: string;
  lastName: string;
  role: 'VENDOR' | 'CLIENT';
}): Promise<string> {
  const { email, name, firstName, lastName, role } = opts;

  const user = await prisma.user.upsert({
    where: { email },
    update: { name, firstName, lastName, role, emailVerified: true, isActive: true },
    create: {
      id: randomUUID(),
      email,
      name,
      firstName,
      lastName,
      role,
      emailVerified: true,
      isActive: true,
    },
  });

  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const existing = await prisma.account.findFirst({
    where: { userId: user.id, providerId: 'credential' },
  });
  if (existing) {
    await prisma.account.update({
      where: { id: existing.id },
      data: { password: passwordHash },
    });
  } else {
    await prisma.account.create({
      data: {
        id: randomUUID(),
        accountId: user.id,
        providerId: 'credential',
        userId: user.id,
        password: passwordHash,
      },
    });
  }

  return user.id;
}

async function main() {
  console.log('Seeding App Review demo accounts...');

  // ── Reference data this seed depends on ──────────────────────────────────
  const goldPlan = await prisma.subscriptionPlan.findUnique({
    where: { tier: 'GOLD' },
  });
  if (!goldPlan) {
    throw new Error(
      'GOLD SubscriptionPlan not found. Run `npm run seed` first to create plans.',
    );
  }
  const photography = await prisma.category.findUnique({
    where: { slug: 'photography' },
  });
  const decor = await prisma.category.findUnique({ where: { slug: 'decor' } });
  if (!photography || !decor) {
    throw new Error(
      'Categories not found. Run `npm run seed` first to create categories.',
    );
  }

  // ── Users ────────────────────────────────────────────────────────────────
  const vendorUserId = await ensureUser({
    email: VENDOR_EMAIL,
    name: 'Aurora Studios',
    firstName: 'Ava',
    lastName: 'Morgan',
    role: 'VENDOR',
  });
  const clientUserId = await ensureUser({
    email: CLIENT_EMAIL,
    name: 'Jordan Blake',
    firstName: 'Jordan',
    lastName: 'Blake',
    role: 'CLIENT',
  });
  console.log('  ✓ vendor + client users');

  // ── Vendor profile (onboarded, KYC approved, Gold tier) ──────────────────
  const vendor = await prisma.vendorProfile.upsert({
    where: { userId: vendorUserId },
    update: {
      businessName: 'Aurora Studios',
      description:
        'Award-winning event photography and styling studio. Weddings, corporate galas and milestone celebrations, captured and designed end to end.',
      businessType: 'LICENSED',
      vendorType: 'BOTH',
      location: LOCATION,
      kycStatus: 'APPROVED',
      isVerified: true,
      subscriptionTier: 'GOLD',
      tags: ['photography', 'decor', 'weddings'],
      eventTypes: ['WEDDING', 'CORPORATE', 'BIRTHDAY'],
    },
    create: {
      userId: vendorUserId,
      businessName: 'Aurora Studios',
      slug: 'aurora-studios-demo',
      description:
        'Award-winning event photography and styling studio. Weddings, corporate galas and milestone celebrations, captured and designed end to end.',
      businessType: 'LICENSED',
      vendorType: 'BOTH',
      location: LOCATION,
      kycStatus: 'APPROVED',
      isVerified: true,
      subscriptionTier: 'GOLD',
      tags: ['photography', 'decor', 'weddings'],
      eventTypes: ['WEDDING', 'CORPORATE', 'BIRTHDAY'],
    },
  });

  // Client profile (onboarded) so the client app side is also review-ready.
  await prisma.clientProfile.upsert({
    where: { userId: clientUserId },
    update: { onboardingComplete: true },
    create: { userId: clientUserId, onboardingComplete: true },
  });
  console.log('  ✓ vendor profile (Gold, KYC approved) + client profile');

  // ── Active Gold subscription (so nothing is gated for the reviewer) ───────
  await prisma.vendorSubscription.upsert({
    where: { id: ID.subscription },
    update: {
      status: 'ACTIVE',
      billingCycle: 'YEARLY',
      currentPeriodStart: daysFromNow(-10),
      currentPeriodEnd: daysFromNow(355),
      provider: 'apple',
      iapPlatform: 'ios',
      iapProductId: 'vendor_gold_yearly',
    },
    create: {
      id: ID.subscription,
      vendorId: vendor.id,
      planId: goldPlan.id,
      status: 'ACTIVE',
      billingCycle: 'YEARLY',
      currentPeriodStart: daysFromNow(-10),
      currentPeriodEnd: daysFromNow(355),
      provider: 'apple',
      iapPlatform: 'ios',
      iapProductId: 'vendor_gold_yearly',
    },
  });
  console.log('  ✓ active Gold subscription');

  // ── Listings ─────────────────────────────────────────────────────────────
  const listings = [
    {
      id: ID.listingPhoto,
      categoryId: photography.id,
      title: 'Signature Wedding Photography',
      description:
        'Full-day coverage with two photographers, a styled engagement shoot and a hand-finished album. Timeless, editorial-quality storytelling.',
      basePrice: 2500,
      priceUnit: 'per event',
      img: 'https://picsum.photos/seed/planovar-photo/900/600',
    },
    {
      id: ID.listingDecor,
      categoryId: decor.id,
      title: 'Luxury Event Styling & Decor',
      description:
        'Concept-to-install styling: florals, tablescapes, lighting and stage design tailored to your theme.',
      basePrice: 1800,
      priceUnit: 'per event',
      img: 'https://picsum.photos/seed/planovar-decor/900/600',
    },
    {
      id: ID.listingAlbum,
      categoryId: photography.id,
      title: 'Corporate Gala Coverage',
      description:
        'Discreet, fast-turnaround photography for conferences and galas, with same-week galleries.',
      basePrice: 1200,
      priceUnit: 'per event',
      img: 'https://picsum.photos/seed/planovar-gala/900/600',
    },
  ];

  for (const l of listings) {
    await prisma.listing.upsert({
      where: { id: l.id },
      update: {
        title: l.title,
        description: l.description,
        basePrice: l.basePrice,
        priceUnit: l.priceUnit,
        isActive: true,
      },
      create: {
        id: l.id,
        vendorId: vendor.id,
        categoryId: l.categoryId,
        title: l.title,
        description: l.description,
        pricingType: 'FIXED',
        basePrice: l.basePrice,
        priceUnit: l.priceUnit,
        location: LOCATION,
        tags: ['featured'],
        isActive: true,
      },
    });
    // One cover image per listing (idempotent: refresh the first media row).
    const media = await prisma.listingMedia.findFirst({
      where: { listingId: l.id },
    });
    if (media) {
      await prisma.listingMedia.update({
        where: { id: media.id },
        data: { url: l.img, type: 'IMAGE' },
      });
    } else {
      await prisma.listingMedia.create({
        data: { listingId: l.id, url: l.img, type: 'IMAGE', sortOrder: 0 },
      });
    }
  }
  console.log(`  ✓ ${listings.length} listings (with images)`);

  // ── Event (client's occasion) ────────────────────────────────────────────
  await prisma.event.upsert({
    where: { id: ID.event },
    update: { eventDate: daysFromNow(7), status: 'PLANNING' },
    create: {
      id: ID.event,
      clientId: clientUserId,
      name: 'Blake & Rivera Wedding',
      type: 'WEDDING',
      status: 'PLANNING',
      eventDate: daysFromNow(7),
      location: LOCATION,
      guestCount: 120,
      description: 'An elegant garden wedding for 120 guests.',
    },
  });

  // ── Bookings: one completed (for the review), one confirmed, one pending ──
  const bookingRows = [
    {
      id: ID.bookingDone,
      listingId: ID.listingPhoto,
      status: 'COMPLETED' as const,
      eventDate: daysFromNow(-20),
      quoteAmount: 2500,
      finalAmount: 2500,
    },
    {
      id: ID.bookingConfirmed,
      listingId: ID.listingDecor,
      status: 'CONFIRMED' as const,
      eventDate: daysFromNow(7),
      quoteAmount: 1800,
      finalAmount: 1800,
    },
    {
      id: ID.bookingPending,
      listingId: ID.listingAlbum,
      status: 'PENDING' as const,
      eventDate: daysFromNow(21),
      quoteAmount: null,
      finalAmount: null,
    },
  ];
  for (const b of bookingRows) {
    await prisma.booking.upsert({
      where: { id: b.id },
      update: { status: b.status, eventDate: b.eventDate },
      create: {
        id: b.id,
        clientId: clientUserId,
        vendorId: vendor.id,
        listingId: b.listingId,
        eventId: ID.event,
        status: b.status,
        eventDate: b.eventDate,
        eventLocation: LOCATION,
        requirements: 'Please arrive 1 hour early for setup.',
        quoteAmount: b.quoteAmount ?? undefined,
        finalAmount: b.finalAmount ?? undefined,
      },
    });
  }
  console.log('  ✓ event + 3 bookings (completed / confirmed / pending)');

  // ── Direct conversation (tied to the confirmed booking) ──────────────────
  await prisma.conversation.upsert({
    where: { id: ID.conversation },
    update: { lastMessageAt: now() },
    create: {
      id: ID.conversation,
      type: 'DIRECT',
      bookingId: ID.bookingConfirmed,
      clientId: clientUserId,
      vendorId: vendor.id,
      lastMessageAt: now(),
    },
  });
  for (const userId of [clientUserId, vendorUserId]) {
    await prisma.conversationParticipant.upsert({
      where: {
        conversationId_userId: { conversationId: ID.conversation, userId },
      },
      update: {},
      create: { conversationId: ID.conversation, userId },
    });
  }

  // ── Quote (sent in the conversation) + line items ────────────────────────
  await prisma.quote.upsert({
    where: { id: ID.quote },
    update: { amount: 1800, status: 'ACCEPTED', isActive: true },
    create: {
      id: ID.quote,
      quoteNumber: 'QT-DEMO-0001',
      bookingId: ID.bookingConfirmed,
      vendorId: vendor.id,
      clientId: clientUserId,
      conversationId: ID.conversation,
      listingId: ID.listingDecor,
      eventId: ID.event,
      amount: 1800,
      description: 'Luxury event styling for the Blake & Rivera wedding.',
      paymentTerms: '50% to reserve the date, balance one week before the event.',
      validUntil: daysFromNow(14),
      status: 'ACCEPTED',
      isActive: true,
    },
  });
  const quoteLines = [
    { id: ID.quoteLine1, label: 'Floral design & installation', amount: 900, sortOrder: 0 },
    { id: ID.quoteLine2, label: 'Tablescapes & lighting', amount: 600, sortOrder: 1 },
    { id: ID.quoteLine3, label: 'Setup & teardown', amount: 300, sortOrder: 2 },
  ];
  for (const li of quoteLines) {
    await prisma.quoteLineItem.upsert({
      where: { id: li.id },
      update: { label: li.label, amount: li.amount },
      create: { quoteId: ID.quote, ...li },
    });
  }

  // ── Messages (a short, realistic thread incl. the quote card) ────────────
  const messages = [
    {
      id: ID.msgClient1,
      senderId: clientUserId,
      content:
        "Hi! We're planning a garden wedding for about 120 guests and love your styling work. Are you available?",
      type: 'TEXT' as const,
      quoteId: null,
      createdAt: daysFromNow(-3),
    },
    {
      id: ID.msgVendor1,
      senderId: vendorUserId,
      content:
        "Hi Jordan, congratulations! Yes, we'd love to be part of your day. I'll put together a styling quote now.",
      type: 'TEXT' as const,
      quoteId: null,
      createdAt: daysFromNow(-3),
    },
    {
      id: ID.msgQuote,
      senderId: vendorUserId,
      content: null,
      type: 'QUOTE' as const,
      quoteId: ID.quote,
      createdAt: daysFromNow(-2),
    },
    {
      id: ID.msgClient2,
      senderId: clientUserId,
      content: 'This looks perfect, thank you. We accept the quote!',
      type: 'TEXT' as const,
      quoteId: null,
      createdAt: daysFromNow(-2),
    },
  ];
  for (const m of messages) {
    await prisma.message.upsert({
      where: { id: m.id },
      update: { content: m.content, type: m.type, quoteId: m.quoteId ?? undefined },
      create: {
        id: m.id,
        conversationId: ID.conversation,
        senderId: m.senderId,
        content: m.content,
        type: m.type,
        quoteId: m.quoteId ?? undefined,
        createdAt: m.createdAt,
      },
    });
  }
  console.log('  ✓ conversation with messages + accepted quote');

  // ── Review on the completed booking (drives the vendor's avg rating) ─────
  await prisma.review.upsert({
    where: { bookingId: ID.bookingDone },
    update: { rating: 5, title: 'Absolutely stunning', body: REVIEW_BODY },
    create: {
      id: ID.review,
      bookingId: ID.bookingDone,
      reviewerId: clientUserId,
      vendorId: vendor.id,
      rating: 5,
      title: 'Absolutely stunning',
      body: REVIEW_BODY,
    },
  });

  // Reflect the review on the vendor + the reviewed listing so the UI stats
  // (avg rating, review count) are populated.
  const agg = await prisma.review.aggregate({
    where: { vendorId: vendor.id },
    _avg: { rating: true },
    _count: true,
  });
  await prisma.vendorProfile.update({
    where: { id: vendor.id },
    data: {
      ratingAvg: agg._avg.rating ?? 0,
      reviewCount: agg._count,
    },
  });
  await prisma.listing.update({
    where: { id: ID.listingPhoto },
    data: { ratingAvg: 5, reviewCount: 1 },
  });
  console.log('  ✓ 5-star review (vendor rating updated)');

  console.log('\nDone. Demo sign-in (both stores use these in App Review notes):');
  console.log(`  Vendor: ${VENDOR_EMAIL} / ${DEMO_PASSWORD}`);
  console.log(`  Client: ${CLIENT_EMAIL} / ${DEMO_PASSWORD}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
