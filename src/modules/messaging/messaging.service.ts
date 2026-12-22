import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { ModerationService } from '../moderation/moderation.service';
import { assertClean } from '../../common/utils/profanity.util';
import { SendMessageDto } from './dto/send-message.dto';
import { ConversationType, MessageType } from '@prisma/client';

@Injectable()
export class MessagingService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(ModerationService) private readonly moderation: ModerationService,
  ) {}

  // ─── Conversations ────────────────────────────────────────────────────────

  async createDirectConversation(
    clientId: string,
    vendorId: string,
    bookingId?: string,
  ) {
    // Check for existing conversation
    if (bookingId) {
      const existing = await this.prisma.conversation.findFirst({
        where: { bookingId },
        include: { participants: true },
      });
      if (existing) return existing;
    } else {
      const existing = await this.prisma.conversation.findFirst({
        where: {
          type: 'DIRECT',
          clientId,
          vendorId,
          bookingId: null,
        },
        include: { participants: true },
      });
      if (existing) return existing;
    }

    // Resolve vendor userId
    const vendor = await this.prisma.vendorProfile.findUnique({
      where: { id: vendorId },
      select: { userId: true },
    });
    if (!vendor) throw new NotFoundException('Vendor not found');

    return this.prisma.conversation.create({
      data: {
        type: 'DIRECT',
        clientId,
        vendorId,
        bookingId: bookingId ?? null,
        participants: {
          create: [
            { userId: clientId },
            { userId: vendor.userId },
          ],
        },
      },
      include: { participants: true },
    });
  }

  async createGroupConversation(
    clientId: string,
    eventId: string,
    groupName?: string,
  ) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { clientId: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.clientId !== clientId) {
      throw new ForbiddenException('Event does not belong to you');
    }

    return this.prisma.conversation.create({
      data: {
        type: 'GROUP',
        clientId,
        eventId,
        groupName: groupName ?? null,
        participants: {
          create: [{ userId: clientId }],
        },
      },
      include: { participants: true },
    });
  }

  /** User ids of every vendor currently sourced for an event. */
  private async eventVendorUserIds(eventId: string): Promise<string[]> {
    const rows = await this.prisma.eventVendor.findMany({
      where: { eventId },
      include: { vendor: { select: { userId: true } } },
    });
    return rows.map((r) => r.vendor.userId);
  }

  /**
   * Get (or create) the single GROUP conversation for an event. On creation the
   * client + all currently-sourced vendors are added; on fetch any newly-sourced
   * vendors are synced in. Only the event owner (client) may call this.
   */
  async getOrCreateEventGroup(userId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { clientId: true, name: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.clientId !== userId) {
      throw new ForbiddenException('Event does not belong to you');
    }

    const vendorUserIds = await this.eventVendorUserIds(eventId);
    const wanted = Array.from(new Set([userId, ...vendorUserIds]));

    const existing = await this.prisma.conversation.findUnique({
      where: { eventId },
      include: { participants: { select: { userId: true } } },
    });

    if (existing) {
      const have = new Set(existing.participants.map((p) => p.userId));
      const missing = wanted.filter((id) => !have.has(id));
      if (missing.length) {
        await this.prisma.conversationParticipant.createMany({
          data: missing.map((uid) => ({ conversationId: existing.id, userId: uid })),
          skipDuplicates: true,
        });
      }
      return this.getConversation(existing.id, userId);
    }

    const created = await this.prisma.conversation.create({
      data: {
        type: 'GROUP',
        clientId: userId,
        eventId,
        groupName: event.name,
        participants: { create: wanted.map((uid) => ({ userId: uid })) },
      },
      select: { id: true },
    });
    return this.getConversation(created.id, userId);
  }

  async addGroupParticipant(
    conversationId: string,
    requesterId: string,
    userId: string,
  ) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: { participants: true },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');
    if (conversation.type !== 'GROUP') {
      throw new BadRequestException('Conversation is not a group');
    }

    const isParticipant = conversation.participants.some(
      (p) => p.userId === requesterId,
    );
    if (!isParticipant) throw new ForbiddenException('Not a participant');

    const alreadyPresent = conversation.participants.some(
      (p) => p.userId === userId,
    );
    if (alreadyPresent) return { message: 'Already a participant' };

    return this.prisma.conversationParticipant.create({
      data: { conversationId, userId },
    });
  }

  async listConversations(userId: string) {
    const participations = await this.prisma.conversationParticipant.findMany({
      where: { userId },
      include: {
        conversation: {
          include: {
            participants: {
              include: { user: { select: { id: true, name: true, image: true } } },
            },
            vendor: {
              select: { logoUrl: true, coverUrl: true, businessName: true },
            },
            messages: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              include: { sender: { select: { id: true, name: true } } },
            },
          },
        },
      },
      orderBy: { conversation: { lastMessageAt: 'desc' } },
    });

    return participations.map((p) => ({
      ...p.conversation,
      unreadCount: p.unreadCount,
      lastMessage: p.conversation.messages[0] ?? null,
    }));
  }

  async getConversation(conversationId: string, userId: string) {
    await this.assertParticipant(conversationId, userId);

    return this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        participants: {
          include: { user: { select: { id: true, name: true, image: true } } },
        },
        vendor: {
          select: { logoUrl: true, coverUrl: true, businessName: true },
        },
        messages: {
          orderBy: { createdAt: 'asc' },
          take: 50,
          include: {
            sender: { select: { id: true, name: true, image: true } },
            attachments: true,
          },
        },
      },
    });
  }

  async sendMessage(
    conversationId: string,
    senderId: string,
    dto: SendMessageDto,
  ) {
    await this.assertParticipant(conversationId, senderId);

    // Trust & Safety (App Store Guideline 1.2): filter objectionable language
    // and prevent contact between blocked users in direct conversations.
    assertClean(dto.content, 'message');
    const convo = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { type: true },
    });
    if (convo?.type === ConversationType.DIRECT) {
      const others = (await this.participantUserIds(conversationId)).filter(
        (id) => id !== senderId,
      );
      const blocked = await this.moderation.blockedUserIds(senderId);
      if (others.some((id) => blocked.includes(id))) {
        throw new ForbiddenException(
          'You can no longer message this user.',
        );
      }
    }

    const [message] = await this.prisma.$transaction([
      this.prisma.message.create({
        data: {
          conversationId,
          senderId,
          content: dto.content ?? null,
          type: dto.type ?? MessageType.TEXT,
          voiceUrl: dto.voiceUrl ?? null,
          voiceDuration: dto.voiceDuration ?? null,
          quoteId: dto.quoteId ?? null,
          attachments: dto.attachments?.length
            ? {
                create: dto.attachments.map((a) => ({
                  url: a.url,
                  publicId: a.publicId ?? null,
                  fileName: a.fileName ?? null,
                  fileType: a.fileType,
                  fileSize: a.fileSize,
                })),
              }
            : undefined,
        },
        include: {
          sender: { select: { id: true, name: true, image: true } },
          attachments: true,
        },
      }),
      this.prisma.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: new Date() },
      }),
      this.prisma.conversationParticipant.updateMany({
        where: { conversationId, userId: { not: senderId } },
        data: { unreadCount: { increment: 1 } },
      }),
    ]);

    // Invalidate cached messages
    await this.redis.del(RedisService.keys.conversationMessages(conversationId));

    return message;
  }

  async markRead(conversationId: string, userId: string) {
    await this.assertParticipant(conversationId, userId);

    const now = new Date();

    const [, updated] = await this.prisma.$transaction([
      this.prisma.conversationParticipant.updateMany({
        where: { conversationId, userId },
        data: { unreadCount: 0, lastReadAt: now },
      }),
      this.prisma.message.updateMany({
        where: {
          conversationId,
          senderId: { not: userId },
          isRead: false,
        },
        data: { isRead: true, readAt: now },
      }),
    ]);

    return { updated: updated.count };
  }

  async getMessages(
    conversationId: string,
    userId: string,
    take = 50,
    cursor?: string,
  ) {
    await this.assertParticipant(conversationId, userId);

    // Hide messages from users in a block relationship with the viewer
    // (App Store Guideline 1.2).
    const blocked = await this.moderation.blockedUserIds(userId);

    return this.prisma.message.findMany({
      where: {
        conversationId,
        ...(cursor ? { id: { lt: cursor } } : {}),
        ...(blocked.length ? { senderId: { notIn: blocked } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
      include: {
        sender: { select: { id: true, name: true, image: true } },
        attachments: true,
        // Structured-card payloads so the client can render quote/invoice/
        // order/to-do cards inline.
        quote: { include: { lineItems: { orderBy: { sortOrder: 'asc' } } } },
        invoice: {
          include: {
            lineItems: { orderBy: { sortOrder: 'asc' } },
          },
        },
        booking: {
          select: {
            id: true,
            status: true,
            fulfilmentType: true,
            finalAmount: true,
            listing: { select: { title: true } },
          },
        },
        todo: { include: { assignments: true } },
      },
    });
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  async isParticipant(conversationId: string, userId: string): Promise<boolean> {
    const p = await this.prisma.conversationParticipant.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
    });
    return !!p;
  }

  /** All participant user ids of a conversation (for per-user room delivery). */
  async participantUserIds(conversationId: string): Promise<string[]> {
    const rows = await this.prisma.conversationParticipant.findMany({
      where: { conversationId },
      select: { userId: true },
    });
    return rows.map((r) => r.userId);
  }

  private async assertParticipant(
    conversationId: string,
    userId: string,
  ): Promise<void> {
    const ok = await this.isParticipant(conversationId, userId);
    if (!ok) throw new ForbiddenException('Not a participant in this conversation');
  }
}
