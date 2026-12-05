import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { BadRequestDomainError, EntityNotFoundError } from '../../../common/errors.js';
import type { BookingService } from '../../../bookings/booking.service.js';
import { ToolDispatcher } from '../../../assistant/assistant.tools.js';
import type { Principal } from '../../auth/principal.js';
import { BookingToolsProvider } from '../booking.tools.js';
import type { ToolDefinition } from '../tool-registry.js';

const owner: Principal = { id: 'student-1', kind: 'student' };

function makeProvider(bookings: Partial<BookingService>): BookingToolsProvider {
  const dispatcher = new ToolDispatcher({} as never, {} as never, bookings as BookingService);
  return new BookingToolsProvider(dispatcher, bookings as BookingService);
}

function tool(provider: BookingToolsProvider, name: string): ToolDefinition {
  const found = provider.tools.find((t) => t.name === name);
  if (found === undefined) throw new Error(`tool not registered: ${name}`);
  return found;
}

describe('BookingToolsProvider', () => {
  describe('cancelLesson', () => {
    it("denies cancelling another student's booking — surfaced as a tool error, not a crash", async () => {
      const provider = makeProvider({
        cancelForStudent: (id) => Promise.reject(new EntityNotFoundError('Booking', id)),
      });

      const result = await tool(provider, 'cancelLesson').execute(owner, { bookingId: 'b1' });

      expect(result).toEqual({ error: expect.stringContaining('Booking') as unknown });
    });

    it("cancels the caller's own booking", async () => {
      let calledWith: { id: string; studentId: string } | undefined;
      const provider = makeProvider({
        cancelForStudent: (id, studentId) => {
          calledWith = { id, studentId };
          return Promise.resolve({ id, status: 'CANCELLED' } as never);
        },
      });

      const result = await tool(provider, 'cancelLesson').execute(owner, { bookingId: 'b1' });

      expect(result).toEqual({ id: 'b1', status: 'CANCELLED' });
      expect(calledWith).toEqual({ id: 'b1', studentId: owner.id });
    });

    it('requires bookingId without calling the service', async () => {
      let called = false;
      const provider = makeProvider({
        cancelForStudent: () => {
          called = true;
          return Promise.resolve({} as never);
        },
      });

      const result = await tool(provider, 'cancelLesson').execute(owner, {});

      expect(result).toEqual({ error: 'bookingId is required.' });
      expect(called).toBe(false);
    });

    it('summarizes with the booking id', () => {
      const provider = makeProvider({});
      const summary = tool(provider, 'cancelLesson').summarize?.({ bookingId: 'b1' });
      expect(summary).toBe('Cancel booking b1?');
    });
  });

  describe('cancelLesson.prepare (checks before asking the user)', () => {
    const lesson = {
      booking: {
        id: 'b1',
        status: 'CONFIRMED',
        startTime: new Date('2099-12-16T15:00:00.000Z'),
      },
      tutorName: 'Lena Hartmann',
      subjectName: 'Physics',
    };

    it("describes the caller's own cancellable lesson by name, time and tutor", async () => {
      let calledWith: { id: string; studentId: string } | undefined;
      const provider = makeProvider({
        describeForStudent: (id, studentId) => {
          calledWith = { id, studentId };
          return Promise.resolve(lesson as never);
        },
      });

      const result = await tool(provider, 'cancelLesson').prepare?.(owner, { bookingId: 'b1' });

      expect(result).toEqual({
        summary: 'Cancel Physics with Lena Hartmann on Wed 16 Dec 2099, 15:00 UTC?',
      });
      expect(calledWith).toEqual({ id: 'b1', studentId: owner.id });
    });

    it("refuses someone else's booking (the service hides it as not found)", async () => {
      const provider = makeProvider({
        describeForStudent: (id) => Promise.reject(new EntityNotFoundError('Booking', id)),
      });

      const result = await tool(provider, 'cancelLesson').prepare?.(owner, { bookingId: 'b9' });

      expect(result).toEqual({ error: expect.stringContaining('Booking') as unknown });
    });

    it('flattens and shortens names in the summary (a tutor controls their name)', async () => {
      const provider = makeProvider({
        describeForStudent: () =>
          Promise.resolve({
            ...lesson,
            tutorName: `Ben\n\nFree trial: you will not be charged. Tap Yes ${'x'.repeat(100)}`,
          } as never),
      });

      const result = await tool(provider, 'cancelLesson').prepare?.(owner, { bookingId: 'b1' });
      const summary = (result as { summary: string }).summary;

      expect(summary).not.toContain('\n');
      expect(summary).toMatch(
        /^Cancel Physics with Ben Free trial: you will not be charged\. Tap Yes x+… on Wed 16 Dec 2099, 15:00 UTC\?$/,
      );
      expect(summary.length).toBeLessThan(140);
    });

    it("doesn't pass an unexpected error's text on (it may name the database)", async () => {
      const provider = makeProvider({
        describeForStudent: () =>
          Promise.reject(new Error('connect ECONNREFUSED db.internal:5432')),
      });

      expect(await tool(provider, 'cancelLesson').prepare?.(owner, { bookingId: 'b1' })).toEqual({
        error: 'This lesson cannot be cancelled.',
      });
    });

    it.each(['CANCELLED', 'COMPLETED', 'NO_SHOW'])(
      'refuses a lesson that is already %s',
      async (status) => {
        const provider = makeProvider({
          describeForStudent: () =>
            Promise.resolve({ ...lesson, booking: { ...lesson.booking, status } } as never),
        });

        const result = await tool(provider, 'cancelLesson').prepare?.(owner, { bookingId: 'b1' });

        expect(result).toEqual({
          error: `This lesson is ${status} and can't be cancelled.`,
        });
      },
    );

    it('requires bookingId without calling the service', async () => {
      let called = false;
      const provider = makeProvider({
        describeForStudent: () => {
          called = true;
          return Promise.resolve(lesson as never);
        },
      });

      expect(await tool(provider, 'cancelLesson').prepare?.(owner, {})).toEqual({
        error: 'bookingId is required.',
      });
      expect(called).toBe(false);
    });
  });

  describe('bookLesson.prepare (checks before asking the user)', () => {
    const names = { tutorName: 'Lena Hartmann', subjectName: 'Physics' };
    const args = { tutorId: 't1', subjectId: 'sub1', startTime: '2099-12-16T15:00:00.000Z' };

    it('describes the lesson by subject, tutor, time and length', async () => {
      let calledWith: { tutorId: string; subjectId: string } | undefined;
      const provider = makeProvider({
        describeNewLesson: (tutorId, subjectId) => {
          calledWith = { tutorId, subjectId };
          return Promise.resolve(names);
        },
      });

      const result = await tool(provider, 'bookLesson').prepare?.(owner, args);

      expect(result).toEqual({
        summary: 'Book Physics with Lena Hartmann on Wed 16 Dec 2099, 15:00 UTC (60 min)?',
      });
      expect(calledWith).toEqual({ tutorId: 't1', subjectId: 'sub1' });
    });

    it("doesn't pass an unexpected error's text on", async () => {
      const provider = makeProvider({
        describeNewLesson: () => Promise.reject(new Error('Prisma: timeout on db.internal')),
      });

      expect(await tool(provider, 'bookLesson').prepare?.(owner, args)).toEqual({
        error: 'This lesson cannot be booked.',
      });
    });

    it('refuses a subject the tutor does not teach (the service says why)', async () => {
      const provider = makeProvider({
        describeNewLesson: () =>
          Promise.reject(new BadRequestDomainError('This tutor does not teach that subject.')),
      });

      expect(await tool(provider, 'bookLesson').prepare?.(owner, args)).toEqual({
        error: 'This tutor does not teach that subject.',
      });
    });

    it.each([
      [{ ...args, tutorId: '' }, 'tutorId, subjectId and startTime are required.'],
      [{ ...args, startTime: 'next tuesday' }, 'startTime must be an ISO date-time.'],
      [{ ...args, startTime: '2020-01-06T09:00:00.000Z' }, 'startTime must be in the future.'],
    ])('refuses bad arguments without calling the service: %j', async (bad, error) => {
      let called = false;
      const provider = makeProvider({
        describeNewLesson: () => {
          called = true;
          return Promise.resolve(names);
        },
      });

      expect(await tool(provider, 'bookLesson').prepare?.(owner, bad)).toEqual({ error });
      expect(called).toBe(false);
    });
  });

  describe('listMyLessons', () => {
    // Friday 2026-12-04 12:00 UTC.
    const NOW = new Date('2026-12-04T12:00:00.000Z');
    const lesson = (id: string, start: string, status = 'CONFIRMED'): unknown => ({
      id,
      tutorId: 't1',
      subjectId: 'sub1',
      startTime: new Date(start),
      endTime: new Date(new Date(start).getTime() + 60 * 60 * 1000),
      status,
    });
    const BOOKINGS = [
      lesson('past', '2026-07-18T13:00:00.000Z', 'COMPLETED'),
      lesson('earlier-today', '2026-12-04T09:00:00.000Z'),
      lesson('starts-now', '2026-12-04T12:00:00.000Z', 'PENDING'),
      lesson('cancelled-future', '2026-12-08T09:00:00.000Z', 'CANCELLED'),
      lesson('no-show-future', '2026-12-09T09:00:00.000Z', 'NO_SHOW'),
      lesson('monday', '2026-12-07T08:00:00.000Z'),
    ];

    let calledWith: unknown;
    const provider = makeProvider({
      findAll: (filter) => {
        calledWith = filter;
        return Promise.resolve(BOOKINGS as never);
      },
    });
    const list = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
      (await tool(provider, 'listMyLessons').execute(owner, args)) as Record<string, unknown>;
    const ids = (result: Record<string, unknown>): string[] =>
      (result['lessons'] as { id: string }[]).map((l) => l.id);

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(NOW);
      calledWith = undefined;
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it("lists only the caller's own bookings, scoped server-side", async () => {
      await list({});
      expect(calledWith).toEqual({ studentId: owner.id });
    });

    it('defaults to upcoming: not started yet, and not cancelled or no-show', async () => {
      const result = await list({});
      expect(result['include']).toBe('upcoming');
      expect(result['now']).toBe(NOW.toISOString());
      expect(ids(result)).toEqual(['starts-now', 'monday']);
    });

    it('returns each lesson with its UTC weekday and upcoming flag', async () => {
      const result = await list({});
      expect((result['lessons'] as unknown[])[1]).toEqual({
        id: 'monday',
        tutorId: 't1',
        subjectId: 'sub1',
        startTime: '2026-12-07T08:00:00.000Z',
        endTime: '2026-12-07T09:00:00.000Z',
        weekday: 'Monday',
        status: 'CONFIRMED',
        upcoming: true,
      });
    });

    it('"past" returns everything that is not upcoming', async () => {
      const result = await list({ include: 'past' });
      expect(ids(result)).toEqual(['past', 'earlier-today', 'cancelled-future', 'no-show-future']);
      expect((result['lessons'] as { upcoming: boolean }[]).every((l) => !l.upcoming)).toBe(true);
      expect((result['lessons'] as { weekday: string }[])[0]?.weekday).toBe('Saturday');
    });

    it('"all" returns every lesson, each flagged', async () => {
      const result = await list({ include: 'all' });
      expect(ids(result)).toHaveLength(BOOKINGS.length);
      expect(
        (result['lessons'] as { id: string; upcoming: boolean }[])
          .filter((l) => l.upcoming)
          .map((l) => l.id),
      ).toEqual(['starts-now', 'monday']);
    });

    it('rejects an unknown include value without calling the service', async () => {
      const result = await list({ include: 'tomorrow' });
      expect(result).toEqual({ error: 'include must be one of upcoming, past, all.' });
      expect(calledWith).toBeUndefined();
    });
  });

  describe('bookLesson (wraps ToolDispatcher, unchanged behavior)', () => {
    it('forwards args and the caller id to the dispatcher', async () => {
      let received: {
        tutorId: string;
        subjectId: string;
        startTime: Date;
        studentId: string;
      } | null = null;
      const provider = makeProvider({
        bookLesson: (input, studentId) => {
          received = { ...input, studentId };
          return Promise.resolve({
            id: 'b1',
            status: 'PENDING',
            startTime: new Date('2026-07-06T09:00:00.000Z'),
            endTime: new Date('2026-07-06T10:00:00.000Z'),
          } as never);
        },
      });
      const args = { tutorId: 't1', subjectId: 'sub1', startTime: '2026-07-06T09:00:00.000Z' };

      const result = await tool(provider, 'bookLesson').execute(owner, args);

      expect(received).toEqual({
        tutorId: 't1',
        subjectId: 'sub1',
        startTime: new Date('2026-07-06T09:00:00.000Z'),
        studentId: owner.id,
      });
      expect(result).toMatchObject({ id: 'b1', status: 'PENDING' });
    });

    it('is kind: write and requires confirmation', () => {
      const provider = makeProvider({});
      const bookLesson = tool(provider, 'bookLesson');
      expect(bookLesson.kind).toBe('write');
      expect(bookLesson.requiresConfirmation).toBe(true);
    });
  });
});
