import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ReportTargetType, ReportStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateReportDto } from './dto/create-report.dto';

/**
 * Trust & Safety: content reports and user blocks (App Store Guideline 1.2).
 *
 * Reports are persisted as PENDING for the team to triage within 24 hours.
 * Blocks are symmetric in effect: once either party blocks the other they can
 * no longer message, and each side's messages are hidden from the other.
 */
@Injectable()
export class ModerationService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  async createReport(reporterId: string, dto: CreateReportDto) {
    const reportedUserId =
      dto.reportedUserId ??
      (await this.resolveOwner(dto.targetType, dto.targetId));

    return this.prisma.contentReport.create({
      data: {
        reporterId,
        targetType: dto.targetType,
        targetId: dto.targetId,
        reportedUserId: reportedUserId ?? null,
        reason: dto.reason,
        details: dto.details ?? null,
      },
      select: { id: true, status: true, createdAt: true },
    });
  }

  /** Best-effort lookup of the user who owns the reported content, for triage. */
  private async resolveOwner(
    type: ReportTargetType,
    id: string,
  ): Promise<string | null> {
    try {
      switch (type) {
        case ReportTargetType.USER:
          return id;
        case ReportTargetType.MESSAGE: {
          const m = await this.prisma.message.findUnique({
            where: { id },
            select: { senderId: true },
          });
          return m?.senderId ?? null;
        }
        case ReportTargetType.REVIEW: {
          const r = await this.prisma.review.findUnique({
            where: { id },
            select: { reviewerId: true },
          });
          return r?.reviewerId ?? null;
        }
        case ReportTargetType.LISTING: {
          const l = await this.prisma.listing.findUnique({
            where: { id },
            select: { vendor: { select: { userId: true } } },
          });
          return l?.vendor?.userId ?? null;
        }
        case ReportTargetType.VENDOR: {
          const v = await this.prisma.vendorProfile.findUnique({
            where: { id },
            select: { userId: true },
          });
          return v?.userId ?? null;
        }
        default:
          return null;
      }
    } catch {
      return null;
    }
  }

  async blockUser(blockerId: string, blockedId: string) {
    if (blockerId === blockedId) {
      throw new BadRequestException('You cannot block yourself.');
    }
    const target = await this.prisma.user.findUnique({
      where: { id: blockedId },
      select: { id: true },
    });
    if (!target) throw new NotFoundException('User not found.');

    await this.prisma.userBlock.upsert({
      where: { blockerId_blockedId: { blockerId, blockedId } },
      create: { blockerId, blockedId },
      update: {},
    });
    return { blocked: true };
  }

  async unblockUser(blockerId: string, blockedId: string) {
    await this.prisma.userBlock.deleteMany({
      where: { blockerId, blockedId },
    });
    return { blocked: false };
  }

  async listBlocked(blockerId: string) {
    const rows = await this.prisma.userBlock.findMany({
      where: { blockerId },
      select: { blockedId: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => ({ userId: r.blockedId, createdAt: r.createdAt }));
  }

  /**
   * All user ids in a block relationship with [userId] in either direction.
   * Used to hide blocked users' content and prevent contact.
   */
  async blockedUserIds(userId: string): Promise<string[]> {
    const rows = await this.prisma.userBlock.findMany({
      where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
      select: { blockerId: true, blockedId: true },
    });
    const ids = new Set<string>();
    for (const r of rows) {
      ids.add(r.blockerId === userId ? r.blockedId : r.blockerId);
    }
    return [...ids];
  }

  /** True when either user has blocked the other. */
  async isBlockedBetween(a: string, b: string): Promise<boolean> {
    const row = await this.prisma.userBlock.findFirst({
      where: {
        OR: [
          { blockerId: a, blockedId: b },
          { blockerId: b, blockedId: a },
        ],
      },
      select: { id: true },
    });
    return !!row;
  }

  // ── Admin moderation queue (App Store Guideline 1.2 operations) ──────────

  private static readonly reporterSelect = {
    id: true,
    name: true,
    email: true,
  } as const;

  /** Paginated report list for the admin queue, newest first. */
  async listReports(params: {
    status?: ReportStatus;
    page?: number;
    take?: number;
  }) {
    const take = Math.min(Math.max(params.take ?? 25, 1), 100);
    const page = Math.max(params.page ?? 1, 1);
    const where: Prisma.ContentReportWhereInput = params.status
      ? { status: params.status }
      : {};

    const [total, items] = await this.prisma.$transaction([
      this.prisma.contentReport.count({ where }),
      this.prisma.contentReport.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * take,
        take,
        include: {
          reporter: { select: ModerationService.reporterSelect },
          reportedUser: { select: ModerationService.reporterSelect },
        },
      }),
    ]);

    return { total, page, take, items };
  }

  /** Counts per status, for the queue's filter badges. */
  async reportStats() {
    const grouped = await this.prisma.contentReport.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    const counts: Record<string, number> = {
      PENDING: 0,
      REVIEWING: 0,
      ACTIONED: 0,
      DISMISSED: 0,
    };
    for (const g of grouped) counts[g.status] = g._count._all;
    counts.total = Object.values(counts).reduce((a, b) => a + b, 0);
    return counts;
  }

  /** Record an admin's decision on a report. */
  async updateReportStatus(
    adminId: string,
    id: string,
    status: ReportStatus,
    note?: string,
  ) {
    const existing = await this.prisma.contentReport.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException('Report not found.');

    const resolved =
      status === ReportStatus.ACTIONED || status === ReportStatus.DISMISSED;

    return this.prisma.contentReport.update({
      where: { id },
      data: {
        status,
        resolutionNote: note ?? undefined,
        reviewedById: adminId,
        reviewedAt: resolved ? new Date() : null,
      },
      include: {
        reporter: { select: ModerationService.reporterSelect },
        reportedUser: { select: ModerationService.reporterSelect },
      },
    });
  }
}
