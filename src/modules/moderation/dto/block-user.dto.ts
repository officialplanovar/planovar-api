import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';

export class BlockUserDto {
  @ApiProperty({ description: 'user.id to block' })
  @IsString()
  @MaxLength(100)
  userId: string;
}
