import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { CreateEventDto, ListSeatsQuery } from './dto';
import { EventsService } from './events.service';

@Controller('events')
export class EventsController {
  constructor(private readonly events: EventsService) {}

  /** Admin endpoint: creates an event with a rows × seatsPerRow seat map. */
  @Post()
  create(@Body() dto: CreateEventDto) {
    return this.events.create(dto);
  }

  @Get(':eventId')
  get(@Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.events.get(eventId);
  }

  @Get(':eventId/availability')
  availability(@Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.events.availability(eventId);
  }

  @Get(':eventId/seats')
  seats(@Param('eventId', ParseUUIDPipe) eventId: string, @Query() q: ListSeatsQuery) {
    return this.events.listSeats(eventId, q);
  }

  @Get(':eventId/stats')
  stats(@Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.events.stats(eventId);
  }
}
