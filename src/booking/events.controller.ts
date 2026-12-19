import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { AdminOnly, Public } from '../auth/auth.guard';
import { CreateEventDto, ListSeatsQuery } from './dto';
import { EventsService } from './events.service';

@Controller('events')
export class EventsController {
  constructor(private readonly events: EventsService) {}

  /** Creates an event with a rows × seatsPerRow seat map. */
  @Post()
  @AdminOnly()
  create(@Body() dto: CreateEventDto) {
    return this.events.create(dto);
  }

  @Get(':eventId')
  @Public()
  get(@Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.events.get(eventId);
  }

  @Get(':eventId/availability')
  @Public()
  availability(@Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.events.availability(eventId);
  }

  @Get(':eventId/seats')
  @Public()
  seats(@Param('eventId', ParseUUIDPipe) eventId: string, @Query() q: ListSeatsQuery) {
    return this.events.listSeats(eventId, q);
  }

  @Get(':eventId/stats')
  @AdminOnly()
  stats(@Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.events.stats(eventId);
  }
}
