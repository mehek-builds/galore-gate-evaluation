import {expect,it} from 'vitest';
import {sessionAt,regularCloseBefore} from '../src/sessions.js';
it.each(['2026-11-27','2026-12-24','2027-11-26'])('early-close regular and extended boundaries: %s',date=>{
 expect(sessionAt(Date.parse(`${date}T12:59:59-05:00`))).toBe('regular');
 expect(sessionAt(Date.parse(`${date}T13:00:00-05:00`))).toBe('after_hours');
 expect(sessionAt(Date.parse(`${date}T16:59:59-05:00`))).toBe('after_hours');
 expect(sessionAt(Date.parse(`${date}T17:00:00-05:00`))).toBe('closed');
 expect(regularCloseBefore(Date.parse(`${date}T13:01:00-05:00`))).toBe(date);
});
