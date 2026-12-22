import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { SessionAuthGuard } from '../../common/guards/session-auth.guard';
import { CreateReportDto } from './dto/create-report.dto';
import { BlockUserDto } from './dto/block-user.dto';
import { ModerationService } from './moderation.service';

@ApiTags('moderation')
@ApiBearerAuth()
@UseGuards(SessionAuthGuard)
@Controller()
export class ModerationController {
  constructor(
    @Inject(ModerationService) private readonly moderation: ModerationService,
  ) {}

  @Post('reports')
  @ApiOperation({ summary: 'Report objectionable content or a user' })
  createReport(@Req() req: Request, @Body() dto: CreateReportDto) {
    return this.moderation.createReport((req as any).user.id, dto);
  }

  @Get('users/me/blocks')
  @ApiOperation({ summary: 'List users the current user has blocked' })
  listBlocks(@Req() req: Request) {
    return this.moderation.listBlocked((req as any).user.id);
  }

  @Post('users/me/blocks')
  @ApiOperation({ summary: 'Block a user' })
  block(@Req() req: Request, @Body() dto: BlockUserDto) {
    return this.moderation.blockUser((req as any).user.id, dto.userId);
  }

  @Delete('users/me/blocks/:userId')
  @ApiOperation({ summary: 'Unblock a user' })
  unblock(@Req() req: Request, @Param('userId') userId: string) {
    return this.moderation.unblockUser((req as any).user.id, userId);
  }
}
