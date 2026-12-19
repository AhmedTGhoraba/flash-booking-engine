import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class SeatLayoutDto {
  @IsInt() @Min(1) @Max(500)
  rows!: number;

  @IsInt() @Min(1) @Max(500)
  seatsPerRow!: number;

  @IsInt() @Min(0) @Max(10_000_000)
  priceCents!: number;
}

export class CreateEventDto {
  @IsString() @Length(1, 200)
  name!: string;

  @IsISO8601()
  startsAt!: string;

  @ValidateNested() @Type(() => SeatLayoutDto)
  layout!: SeatLayoutDto;
}

export class CreateHoldDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ArrayUnique() @IsUUID('all', { each: true })
  seatIds!: string[];
}

export const SEAT_STATUSES = ['AVAILABLE', 'HELD', 'SOLD'] as const;
export type SeatStatus = (typeof SEAT_STATUSES)[number];

export class ListSeatsQuery {
  @IsOptional() @IsIn(SEAT_STATUSES)
  status?: SeatStatus;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000)
  limit?: number;

  /** Keyset cursor: the last seat id from the previous page. */
  @IsOptional() @IsUUID()
  after?: string;
}
