import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { ReportStatus } from '@prisma/client';

export class UpdateReportDto {
  @ApiProperty({ enum: ReportStatus, description: 'New status for the report' })
  @IsEnum(ReportStatus)
  status: ReportStatus;

  @ApiPropertyOptional({ description: 'Optional note on the decision taken' })
  @IsString()
  @IsOptional()
  @MaxLength(1000)
  note?: string;
}
