import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { UserRole } from '@prisma/client';
import { SessionAuthGuard } from '../../common/guards/session-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuditService } from '../../common/audit/audit.service';
import { ModerationService } from './moderation.service';
import { AdminReportQueryDto } from './dto/admin-report-query.dto';
import { UpdateReportDto } from './dto/update-report.dto';

@ApiTags('Admin – Moderation')
@ApiBearerAuth()
@UseGuards(SessionAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
@Controller('admin/moderation')
export class AdminModerationController {
  constructor(
    @Inject(ModerationService) private readonly moderation: ModerationService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Get('reports')
  @ApiOperation({ summary: 'List content reports (filter by status)' })
  listReports(@Query() query: AdminReportQueryDto) {
    return this.moderation.listReports(query);
  }

  @Get('reports/stats')
  @ApiOperation({ summary: 'Report counts per status' })
  stats() {
    return this.moderation.reportStats();
  }

  @Patch('reports/:id')
  @ApiOperation({ summary: 'Action a report (review / actioned / dismissed)' })
  @ApiParam({ name: 'id', description: 'Report UUID' })
  async updateReport(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: UpdateReportDto,
  ) {
    const adminId = (req as any).user.id as string;
    const updated = await this.moderation.updateReportStatus(
      adminId,
      id,
      dto.status,
      dto.note,
    );
    this.audit.record({
      userId: adminId,
      action: `moderation.report.${dto.status.toLowerCase()}`,
      resourceType: 'content_report',
      resourceId: id,
      metadata: { status: dto.status, note: dto.note ?? null },
      ipAddress: req.ip ?? null,
    });
    return updated;
  }
}
