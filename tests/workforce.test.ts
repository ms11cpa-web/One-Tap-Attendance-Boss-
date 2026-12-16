import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateLeaveDetails, calculateLeaveBreakdown, calculateProratedEntitlement, dateRange, isValidDateString, parseDaysByYear, parseWeeklyHolidays, getHalfDaySchedule } from '../src/server/utils/workforce.ts';

test('leave calculation excludes configured weekly holidays', () => {
  const result=calculateLeaveDetails({
    startDate:'2026-12-17',endDate:'2026-12-20',isHalfDay:false,
    weeklyHolidays:['Friday','Saturday'],holidays:[],excludeWeeklyHolidays:true,excludePublicHolidays:true,
  });
  assert.deepEqual(result.breakdown,{'2026':2});
  assert.deepEqual(result.chargeableDates.map(x=>x.date),['2026-12-17','2026-12-20']);
  assert.deepEqual(result.excludedDates.map(x=>x.reason),['Weekly day off','Weekly day off']);
});

test('leave calculation splits requests across calendar years', () => {
  const result=calculateLeaveBreakdown({
    startDate:'2026-12-31',endDate:'2027-01-03',isHalfDay:false,
    weeklyHolidays:['Friday','Saturday'],holidays:[],excludeWeeklyHolidays:true,excludePublicHolidays:true,
  });
  assert.deepEqual(result,{'2026':1,'2027':1});
});

test('full-day public holidays are excluded and half-day holidays count as half a day', () => {
  const result=calculateLeaveDetails({
    startDate:'2026-12-14',endDate:'2026-12-16',isHalfDay:false,weeklyHolidays:[],
    holidays:[{date:'2026-12-14',name:'Full holiday',is_full_day:1},{date:'2026-12-15',name:'Half holiday',is_full_day:0}],
    excludeWeeklyHolidays:true,excludePublicHolidays:true,
  });
  assert.deepEqual(result.breakdown,{'2026':1.5});
  assert.deepEqual(result.chargeableDates,[{date:'2026-12-15',days:0.5},{date:'2026-12-16',days:1}]);
  assert.equal(result.excludedDates[0].reason,'Company holiday: Full holiday');
});

test('half-day leave deducts 0.5 and must be a single valid date', () => {
  const result=calculateLeaveBreakdown({
    startDate:'2026-12-14',endDate:'2026-12-14',isHalfDay:true,weeklyHolidays:[],holidays:[],
    excludeWeeklyHolidays:true,excludePublicHolidays:true,
  });
  assert.deepEqual(result,{'2026':0.5});
  assert.throws(()=>calculateLeaveBreakdown({
    startDate:'2026-12-14',endDate:'2026-12-15',isHalfDay:true,weeklyHolidays:[],holidays:[],
    excludeWeeklyHolidays:true,excludePublicHolidays:true,
  }),/single date/);
});

test('date validation rejects impossible dates and oversized ranges', () => {
  assert.equal(isValidDateString('2026-02-29'),false);
  assert.equal(isValidDateString('2026-12-15'),true);
  assert.equal(dateRange('2026-12-15','2026-12-14').length,0);
  assert.throws(()=>calculateLeaveBreakdown({
    startDate:'2026-01-01',endDate:'2027-01-02',isHalfDay:false,weeklyHolidays:[],holidays:[],
    excludeWeeklyHolidays:false,excludePublicHolidays:false,
  }),/366/);
});

test('legacy leave breakdown and weekly holiday values are parsed safely', () => {
  assert.deepEqual(parseDaysByYear('{"2026":2,"2027":1.5}',2026,4),{'2026':2,'2027':1.5});
  assert.deepEqual(parseDaysByYear('{}',2026,4),{'2026':4});
  assert.deepEqual(parseWeeklyHolidays('["Friday","Saturday","Friday"]'),['Friday','Saturday']);
  assert.deepEqual(parseWeeklyHolidays('not-json'),['Friday','Saturday']);
});


test('new-joiner entitlement is prorated correctly, including leap years', () => {
  assert.equal(calculateProratedEntitlement(14,'2026-01-02',2026),13.96);
  assert.equal(calculateProratedEntitlement(14,'2026-12-31',2026),0.04);
  assert.equal(calculateProratedEntitlement(14,'2028-02-29',2028),11.74);
  assert.equal(calculateProratedEntitlement(14,'2027-01-01',2026),0);
  assert.equal(calculateProratedEntitlement(14,'2026-01-01',2026),14);
});

test('half-day leave creates the correct working window for either half', () => {
  const schedule={weeklyHolidays:['Friday','Saturday'],workStartTime:'11:00',workEndTime:'19:00',gracePeriodMinutes:15,scheduledDurationMinutes:480,halfDayHours:4};
  assert.deepEqual(getHalfDaySchedule(schedule,'first_half'),{startTime:'15:00',endTime:'19:00',scheduledMinutes:240});
  assert.deepEqual(getHalfDaySchedule(schedule,'second_half'),{startTime:'11:00',endTime:'15:00',scheduledMinutes:240});
});
