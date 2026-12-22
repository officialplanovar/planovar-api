import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ReportTargetType } from '@prisma/client';

export class CreateReportDto {
  @ApiProperty({ enum: ReportTargetType, description: 'Kind of content reported' })
  @IsEnum(ReportTargetType)
  targetType: ReportTargetType;

  @ApiProperty({ description: 'ID of the reported entity (user id or entity UUID)' })
  @IsString()
  @MaxLength(100)
  targetId: string;

  @ApiPropertyOptional({ description: 'user.id of the content owner, when known' })
  @IsString()
  @IsOptional()
  @MaxLength(100)
  reportedUserId?: string;

  @ApiProperty({ description: 'Short reason label, e.g. "Harassment"' })
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  reason: string;

  @ApiPropertyOptional({ description: 'Optional free-text detail' })
  @IsString()
  @IsOptional()
  @MaxLength(1000)
  details?: string;
}
