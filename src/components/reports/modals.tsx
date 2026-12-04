'use client';

// Reports — pop-up windows: manual booking / reschedule / book next class,
// AI booking, reminders, message, cancel, and booking details.

import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ActiveItemDTO,
  AvailabilityConflictDTO,
  BoardDTO,
  BookingCheckDTO,
  CalendarDTO,
  LearnerDTO,
  LessonBrief,
  ReminderDTO,
  SuggestDTO,
} from '@/lib/driving/reports/dto';
import type { ReminderKey } from '@/lib/driving/types';
import { Icon } from './icons';
import { reportsApi, ApiError, notifyText } from './api';
import { useNow } from './use-now';
import {
  addDays,
  daysBetween,
  durationLabel,
  firstName,
  hhmmOf,
  localDate,
  localHHMM,
  localToIso,
  longDate,
  minutesOf,
  ordinal,
  shortDate,
  timeStr,
} from './format';

// -------------------------------------------------------
// Shared bits
// -------------------------------------------------------

export const LESSON_TYPES: Array<{ value: string; label: string }> = [
  { value: 'first_lesson', label: 'First lesson' },
  { value: 'standard', label: 'Standard lesson' },
  { value: 'intensive', label: 'Intensive lesson' },
  { value: 'refresher', label: 'Refresher lesson' },
  { value: 'mock_test', label: 'Mock test' },
];
export const lessonTypeLabel = (t: string) => LESSON_TYPES.find((x) => x.value === t)?.label ?? 'Lesson';

const REMINDERS: Array<{ key: Exclude<ReminderKey, 'manual'>; label: string }> = [
  { key: 'day_before', label: 'The day before (6pm)' },
  { key: 'morning', label: 'Morning of the class (8am)' },
  { key: 'two_hours', label: '2 hours before' },
];
const DEFAULT_REMINDERS: ReminderKey[] = ['day_before', 'two_hours'];

export function reminderAt(key: ReminderKey, startsAt: string, tz: string): string {
  const day = localDate(startsAt, tz);
  if (key === 'day_before') return localToIso(addDays(day, -1), '18:00', tz);
  if (key === 'morning') return localToIso(day, '08:00', tz);
  return new Date(Date.parse(startsAt) - 2 * 3600 * 1000).toISOString();
}

export interface Done {
  message: string;
  bad?: boolean;
}

function ReminderChips({
  value,
  onChange,
  startsAt,
  tz,
}: {
  value: ReminderKey[];
  onChange: (v: ReminderKey[]) => void;
  startsAt: string | null;
  tz: string;
}) {
  const now = useNow();
  return (
    <fieldset className="field">
      <legend>Reminders on WhatsApp</legend>
      <div className="chips">
        {REMINDERS.map((r) => {
          const tooLate = startsAt ? Date.parse(reminderAt(r.key, startsAt, tz)) <= now : false;
          return (
            <label className="chip" key={r.key}>
              <input
                type="checkbox"
                checked={value.includes(r.key) && !tooLate}
                disabled={tooLate}
                onChange={(e) => onChange(e.target.checked ? [...value, r.key] : value.filter((k) => k !== r.key))}
              />
              <span>{r.label}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function NotifyTick({ value, onChange, learner, what }: { value: boolean; onChange: (v: boolean) => void; learner: LearnerDTO; what: string }) {
  return (
    <>
      <label className="tick-row">
        <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
        <span>Tell {firstName(learner.name)} on WhatsApp {what}</span>
      </label>
      {value && !learner.window_open && <WindowWarning learner={learner} />}
    </>
  );
}

export function WindowWarning({ learner }: { learner: LearnerDTO }) {
  return (
    <div className="check warn" role="note">
      <Icon name="warn" />
      <span>
        {firstName(learner.name)} hasn&apos;t messaged in the last 24 hours. WhatsApp may refuse normal messages until they
        write again (it needs an approved template).
      </span>
    </div>
  );
}

function LicenceNote({ learner }: { learner: LearnerDTO }) {
  if (learner.licence_type === 'provisional' || learner.licence_type === 'full' || learner.licence_type === null) return null;
  const msg =
    learner.licence_type === 'applied'
      ? `${firstName(learner.name)} is still waiting for their provisional licence. Road lessons can start once it arrives.`
      : `${firstName(learner.name)} has not applied for a provisional licence yet. They need one before any road lessons.`;
  return (
    <div className="check warn">
      <Icon name="warn" />
      <span>{msg}</span>
    </div>
  );
}

function ErrorBox({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <div className="check bad" role="alert">
      <Icon name="warn" />
      <span>{text}</span>
    </div>
  );
}

function InstructorSelect({ board, value, onChange, id }: { board: BoardDTO; value: string; onChange: (v: string) => void; id: string }) {
  if (board.instructors.length <= 1) return null;
  return (
    <div className="field">
      <label htmlFor={id}>Instructor</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        {board.instructors.map((i) => (
          <option key={i.id} value={i.id}>
            {i.name}
            {i.transmission ? ` (${i.transmission})` : ''}
          </option>
        ))}
      </select>
    </div>
  );
}

// -------------------------------------------------------
// Manual booking / reschedule / book next class
// -------------------------------------------------------

export type ManualMode = 'book' | 'next' | 'reschedule';

export function ManualBookingModal({
  mode,
  learner,
  lesson,
  board,
  initial,
  onClose,
  onDone,
}: {
  mode: ManualMode;
  learner: LearnerDTO;
  /** The lesson being moved (reschedule) or the one to follow (next). */
  lesson?: LessonBrief | null;
  board: BoardDTO;
  /** Pre-filled day and start time (school-local). */
  initial?: { date: string; start: string } | null;
  onClose: () => void;
  onDone: (d: Done) => void;
}) {
  const tz = board.timezone;
  const defaults = useMemo(() => {
    const len = lesson?.duration_minutes || board.default_lesson_minutes || 60;
    if (initial) return { date: initial.date, start: initial.start, len };
    if (lesson && mode === 'reschedule') {
      return { date: localDate(lesson.starts_at, tz), start: localHHMM(lesson.starts_at, tz), len };
    }
    if (lesson && mode === 'next') {
      return { date: addDays(localDate(lesson.starts_at, tz), 7), start: localHHMM(lesson.starts_at, tz), len };
    }
    const pref = learner.preferred_slots.find((p) => p.date >= board.today);
    if (pref) return { date: pref.date, start: pref.from, len };
    return { date: addDays(board.today, 1), start: '10:00', len };
  }, [board, initial, learner, lesson, mode, tz]);

  const [instructorId, setInstructorId] = useState(lesson?.instructor_id ?? board.instructors[0]?.id ?? '');
  const [date, setDate] = useState(defaults.date);
  const [start, setStart] = useState(defaults.start);
  const [end, setEnd] = useState(hhmmOf(minutesOf(defaults.start) + defaults.len));
  const [lessonType, setLessonType] = useState(
    mode === 'reschedule' && lesson ? String(lesson.lesson_type) : learner.stage.kind === 'enquiry' ? 'first_lesson' : 'standard',
  );
  const [reminders, setReminders] = useState<ReminderKey[]>(DEFAULT_REMINDERS);
  const [notify, setNotify] = useState(true);
  const [check, setCheck] = useState<{ state: 'idle' | 'checking' | 'done' | 'error'; data?: BookingCheckDTO; error?: string }>({ state: 'idle' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const startIso = date && start ? localToIso(date, start, tz) : null;
  const endIso = date && end ? localToIso(date, end, tz) : null;
  const mins = startIso && endIso ? Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60000) : 0;

  // Keep the length when the start time changes
  const lenRef = useRef(defaults.len);
  useEffect(() => {
    if (mins > 0) lenRef.current = mins;
  }, [mins]);
  const changeStart = (v: string) => {
    setStart(v);
    if (/^\d{2}:\d{2}$/.test(v)) setEnd(hhmmOf(minutesOf(v) + lenRef.current));
  };

  // Live check against the diary
  useEffect(() => {
    setError(null);
    if (!instructorId || !startIso || !endIso) return setCheck({ state: 'idle' });
    if (mins <= 0) return setCheck({ state: 'error', error: 'The end time must be after the start time.' });
    if (Date.parse(startIso) <= Date.now()) return setCheck({ state: 'error', error: 'That time has already passed. Pick a later time.' });
    if (localDate(endIso, tz) !== date && localHHMM(endIso, tz) !== '00:00') {
      return setCheck({ state: 'error', error: 'The lesson must finish on the same day.' });
    }
    setCheck({ state: 'checking' });
    let live = true;
    const t = setTimeout(() => {
      reportsApi
        .check({
          instructor_id: instructorId,
          starts_at: startIso,
          ends_at: endIso,
          learner_id: learner.id,
          lesson_type: lessonType,
          reschedule_of: mode === 'reschedule' ? lesson?.id ?? null : null,
        })
        .then((data) => live && setCheck({ state: 'done', data }))
        .catch((e: Error) => live && setCheck({ state: 'error', error: e.message }));
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [instructorId, startIso, endIso, mins, lessonType, learner.id, lesson, mode, date, tz]);

  const clash = check.data?.clash;
  const warnings = check.data?.warnings ?? [];
  const canSave = check.state === 'done' && !clash && !saving;

  const save = async () => {
    if (!startIso || !endIso || !canSave) return;
    setSaving(true);
    setError(null);
    try {
      const res = await reportsApi.book({
        learner_id: learner.id,
        instructor_id: instructorId,
        starts_at: startIso,
        ends_at: endIso,
        lesson_type: lessonType,
        reminders,
        notify,
        force: warnings.length > 0,
        reschedule_of: mode === 'reschedule' ? lesson?.id ?? null : null,
      });
      const what = mode === 'reschedule' ? 'Lesson moved' : `${lessonTypeLabel(lessonType)} booked`;
      onDone({
        message:
          `${what} for ${learner.name}: ${shortDate(date)}, ${timeStr(startIso, tz)}–${timeStr(endIso, tz)}.` +
          notifyText(res.notification, firstName(learner.name)),
        bad: res.notification.attempted && !res.notification.sent,
      });
    } catch (e) {
      if (e instanceof ApiError && e.body.code === 'warnings') {
        setCheck({ state: 'done', data: { ok: false, clash: null, warnings: (e.body.warnings as string[]) ?? [] } });
      } else {
        setError(e instanceof Error ? e.message : 'Could not book the lesson.');
      }
    } finally {
      setSaving(false);
    }
  };

  const title = mode === 'reschedule' ? 'Reschedule lesson' : mode === 'next' ? 'Book next class' : 'Manual booking';
  return (
    <>
      <h2 id="mTitle">{title}</h2>
      <p className="m-sub">
        {mode === 'reschedule' && lesson ? (
          <>
            Moving <b>{learner.name}</b>&apos;s lesson on <b>{shortDate(localDate(lesson.starts_at, tz))}, {timeStr(lesson.starts_at, tz)}</b>. Pick the new day and times.
          </>
        ) : (
          <>
            Choose a day, start time and end time for <b>{learner.name}</b>. Any minute is fine (e.g. 10:47).
          </>
        )}
      </p>
      <LicenceNote learner={learner} />
      <InstructorSelect board={board} value={instructorId} onChange={setInstructorId} id="mbInstructor" />
      <div className="field">
        <label htmlFor="mbDate">Day</label>
        <input id="mbDate" type="date" min={board.today} value={date} onChange={(e) => setDate(e.target.value)} data-autofocus />
      </div>
      <div className="row2">
        <div className="field">
          <label htmlFor="mbStart">Start time</label>
          <input id="mbStart" type="time" step={60} value={start} onChange={(e) => changeStart(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="mbEnd">End time</label>
          <input id="mbEnd" type="time" step={60} value={end} onChange={(e) => setEnd(e.target.value)} />
        </div>
      </div>
      <fieldset className="field">
        <legend>Quick length</legend>
        <div className="chips">
          {[60, 90, 120].map((m) => (
            <label className="chip" key={m}>
              <input
                type="radio"
                name="mbLen"
                checked={mins === m}
                onChange={() => {
                  lenRef.current = m;
                  setEnd(hhmmOf(minutesOf(start) + m));
                }}
              />
              <span>{durationLabel(m)}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="field">
        <label htmlFor="mbType">Type of class</label>
        <select id="mbType" value={lessonType} onChange={(e) => setLessonType(e.target.value)}>
          {LESSON_TYPES.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </select>
      </div>

      <div className={`check ${check.state === 'error' || clash ? 'bad' : warnings.length ? 'warn' : check.state === 'done' ? 'ok' : 'wait'}`} role="status">
        <Icon name={check.state === 'done' && !clash && !warnings.length ? 'check' : check.state === 'checking' || check.state === 'idle' ? 'clock' : 'warn'} />
        <span>
          {check.state === 'idle' && 'Pick a day and times.'}
          {check.state === 'checking' && 'Checking the diary…'}
          {check.state === 'error' && check.error}
          {check.state === 'done' && clash &&
            `This clashes with ${clash.learner_name}, ${timeStr(clash.starts_at, tz)} to ${timeStr(clash.ends_at, tz)}. Pick another time.`}
          {check.state === 'done' && !clash && !warnings.length && startIso && endIso &&
            `You are free. ${longDate(date)}, ${timeStr(startIso, tz)} to ${timeStr(endIso, tz)} (${durationLabel(mins)}).`}
          {check.state === 'done' && !clash && warnings.length > 0 && (
            <>
              No clash, but please check:
              <ul>
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </>
          )}
        </span>
      </div>

      <ReminderChips value={reminders} onChange={setReminders} startsAt={startIso} tz={tz} />
      <NotifyTick value={notify} onChange={setNotify} learner={learner} what={mode === 'reschedule' ? 'about the new time' : 'about this booking'} />
      <ErrorBox text={error} />
      <div className="m-foot">
        <button className="btn btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={!canSave} onClick={save}>
          {saving ? 'Saving…' : warnings.length ? (mode === 'reschedule' ? 'Move anyway' : 'Book anyway') : mode === 'reschedule' ? 'Move lesson' : 'Book lesson'}
        </button>
      </div>
    </>
  );
}

// -------------------------------------------------------
// AI booking
// -------------------------------------------------------

export function AiBookingModal({
  learner,
  board,
  onClose,
  onDone,
  onManual,
}: {
  learner: LearnerDTO;
  board: BoardDTO;
  onClose: () => void;
  onDone: (d: Done) => void;
  onManual: () => void;
}) {
  const tz = board.timezone;
  const [instructorId, setInstructorId] = useState<string | null>(null);
  const [duration, setDuration] = useState(board.default_lesson_minutes || 60);
  const [data, setData] = useState<SuggestDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState(0);
  const [reminders, setReminders] = useState<ReminderKey[]>(DEFAULT_REMINDERS);
  const [notify, setNotify] = useState(true);
  const [saving, setSaving] = useState(false);
  const [lessonType, setLessonType] = useState(learner.stage.kind === 'enquiry' ? 'first_lesson' : 'standard');
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let live = true;
    setLoading(true);
    reportsApi
      .suggest(learner.id, instructorId, duration)
      .then((d) => {
        if (!live) return;
        setData(d);
        setPicked(0);
        if (!instructorId) setInstructorId(d.instructor_id);
      })
      .catch((e: Error) => live && setError(e.message))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [learner.id, instructorId, duration, nonce]);

  const option = data?.options[picked] ?? null;

  const book = async (force = false) => {
    if (!data || !option) return;
    setSaving(true);
    setError(null);
    try {
      const res = await reportsApi.book({
        learner_id: learner.id,
        instructor_id: data.instructor_id,
        starts_at: option.start,
        ends_at: option.end,
        lesson_type: lessonType,
        reminders,
        notify,
        force,
      });
      onDone({
        message:
          `${lessonTypeLabel(lessonType)} booked for ${learner.name}: ${shortDate(localDate(option.start, tz))}, ${timeStr(option.start, tz)}.` +
          notifyText(res.notification, firstName(learner.name)),
        bad: res.notification.attempted && !res.notification.sent,
      });
    } catch (e) {
      if (e instanceof ApiError && e.body.code === 'warnings') {
        const w = ((e.body.warnings as string[]) ?? []).join(' ');
        if (window.confirm(`${w}\n\nBook anyway?`)) return book(true);
      } else {
        setError(e instanceof Error ? e.message : 'Could not book the lesson.');
        // The diary changed under us (slot just taken): refresh the suggestions
        if (e instanceof ApiError && e.status === 409) setNonce((n) => n + 1);
      }
    } finally {
      setSaving(false);
    }
  };

  const why =
    learner.days_to_test === null
      ? 'No test booked yet, so extra picks are steady, spaced-out times.'
      : learner.priority === 'High'
        ? `Their test is ${learner.days_to_test <= 1 ? (learner.days_to_test === 0 ? 'today' : 'tomorrow') : `in ${learner.days_to_test} days`}, so extra picks are the earliest free times.`
        : learner.priority === 'Medium'
          ? `Their test is in ${learner.days_to_test} days, so extra picks are spread out to leave time to practise.`
          : `Their test is in ${learner.days_to_test} days, so there is no rush. Extra picks are spaced out.`;

  return (
    <>
      <h2 id="mTitle">{loading && !data ? 'AI booking' : `Best times for ${firstName(learner.name)}`}</h2>
      <p className="m-sub">
        {loading && !data
          ? `Checking ${firstName(learner.name)}'s preferred times against the diary…`
          : `${firstName(learner.name)}'s preferred dates and times, checked against ${data?.instructor_name ?? 'the instructor'}'s real diary.`}
      </p>
      <LicenceNote learner={learner} />

      {(board.instructors.length > 1 || data) && (
        <div className={board.instructors.length > 1 ? 'row2' : undefined}>
          <InstructorSelect board={board} value={instructorId ?? ''} onChange={setInstructorId} id="aiInstructor" />
          <div className="field">
            <label htmlFor="aiLen">Lesson length</label>
            <select id="aiLen" value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
              {[60, 90, 120].map((m) => (
                <option key={m} value={m}>
                  {durationLabel(m)}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {loading && (
        <div className="skel" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
      )}
      <ErrorBox text={error} />

      {!loading && data && (
        <>
          <h3 className="sec">What they asked for</h3>
          {data.checks.length === 0 ? (
            <p className="none">They haven&apos;t given preferred dates and times yet. {why}</p>
          ) : (
            <ul className="prefs">
              {data.checks.map((c) => (
                <li key={c.index} className={c.status === 'available' ? 'ok' : c.status === 'past' ? 'past' : 'no'}>
                  <Icon name={c.status === 'available' ? 'check' : c.status === 'past' ? 'clock' : 'x'} />
                  <span>
                    <b>
                      {shortDate(c.pref.date)}, {c.pref.to ? `${c.pref.from}–${c.pref.to}` : c.pref.from}
                      {c.pref.text ? ` ("${c.pref.text}")` : ''}
                    </b>
                    <small>
                      {c.status === 'available' && c.option && `Free: ${timeStr(c.option.start, tz)} to ${timeStr(c.option.end, tz)}`}
                      {c.status === 'past' && 'This date has already passed.'}
                      {c.status === 'unavailable' &&
                        `${c.reason ?? 'Not free.'}${c.option ? ` Nearest free: ${shortDate(localDate(c.option.start, tz))}, ${timeStr(c.option.start, tz)}.` : ''}`}
                    </small>
                  </span>
                </li>
              ))}
            </ul>
          )}

          <h3 className="sec">Pick a time to book</h3>
          {data.options.length === 0 ? (
            <p className="none">No free times in the next three weeks. Pick a time yourself instead.</p>
          ) : (
            <div className="slots" role="radiogroup" aria-label="Suggested lesson times">
              {data.options.map((o, i) => (
                <label className="slot" key={o.start}>
                  <input type="radio" name="aiSlot" checked={picked === i} onChange={() => setPicked(i)} data-autofocus={i === 0 || undefined} />
                  <span className="slot-main">
                    <b>{longDate(localDate(o.start, tz))}</b>
                    <span>
                      {timeStr(o.start, tz)} to {timeStr(o.end, tz)} · {o.note}
                    </span>
                  </span>
                  <span className={`slot-tag ${o.kind === 'preferred' ? 'pref' : o.kind === 'nearest' ? 'near' : ''}`}>
                    {o.kind === 'preferred' ? 'Their choice' : o.kind === 'nearest' ? 'Nearest free' : 'AI pick'}
                  </span>
                </label>
              ))}
            </div>
          )}

          {data.options.length > 0 && (
            <>
              <div className="field">
                <label htmlFor="aiType">Type of class</label>
                <select id="aiType" value={lessonType} onChange={(e) => setLessonType(e.target.value)}>
                  {LESSON_TYPES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
              <ReminderChips value={reminders} onChange={setReminders} startsAt={option?.start ?? null} tz={tz} />
              <NotifyTick value={notify} onChange={setNotify} learner={learner} what="about this booking" />
            </>
          )}
          <button className="link" onClick={onManual}>
            I would rather pick my own time
          </button>
        </>
      )}

      <div className="m-foot">
        <button className="btn btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={!option || saving || loading} onClick={() => book()}>
          {saving ? 'Booking…' : 'Book this time'}
        </button>
      </div>
    </>
  );
}

// -------------------------------------------------------
// Reminders
// -------------------------------------------------------

function reminderStatus(r: ReminderDTO, tz: string): { text: string; cls: string } {
  if (r.status === 'sent' || r.status === 'delivered') {
    return { text: `Sent ${shortDate(localDate(r.sent_at ?? r.scheduled_at, tz))}, ${timeStr(r.sent_at ?? r.scheduled_at, tz)}`, cls: 'ok' };
  }
  if (r.status === 'failed') return { text: `Failed${r.error ? `: ${r.error}` : ''}`, cls: 'bad' };
  return { text: `Will send ${shortDate(localDate(r.scheduled_at, tz))}, ${timeStr(r.scheduled_at, tz)}`, cls: 'wait' };
}

export function ReminderList({ reminders, tz }: { reminders: ReminderDTO[]; tz: string }) {
  if (!reminders.length) return <p className="none">No reminders set yet.</p>;
  return (
    <ul className="items">
      {reminders.map((r) => {
        const s = reminderStatus(r, tz);
        return (
          <li key={r.id}>
            <Icon name="bell" />
            <span>
              {r.label}
              <small>by WhatsApp</small>
            </span>
            <span className={`st ${s.cls}`}>{s.text}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function RemindersModal({
  item,
  board,
  onClose,
  onDone,
}: {
  item: ActiveItemDTO;
  board: BoardDTO;
  onClose: () => void;
  onDone: (d: Done) => void;
}) {
  const tz = board.timezone;
  const now = useNow();
  const { lesson, learner } = item;
  const current = item.reminders
    .filter((r) => r.key && r.key !== 'manual' && r.status !== 'cancelled' && r.status !== 'failed')
    .map((r) => r.key as ReminderKey);
  const [keys, setKeys] = useState<ReminderKey[]>(current);
  const [saving, setSaving] = useState<false | 'save' | 'now'>(false);
  const [error, setError] = useState<string | null>(null);
  const automatic = item.reminders.filter((r) => !r.key);

  const save = async () => {
    setSaving('save');
    setError(null);
    try {
      const res = await reportsApi.setReminders(lesson.id, keys);
      const n = keys.length - res.reminders_skipped.length;
      onDone({ message: n ? `${n === 1 ? '1 reminder' : `${n} reminders`} set for ${learner.name} (WhatsApp).` : `No reminders set for ${learner.name}.` });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save reminders.');
    } finally {
      setSaving(false);
    }
  };
  const sendNow = async () => {
    setSaving('now');
    setError(null);
    try {
      const res = await reportsApi.remindNow(lesson.id);
      onDone({
        message: res.notification.sent
          ? `Reminder sent to ${learner.name}${res.notification.demo ? ' (demo mode: logged, not sent)' : ''}.`
          : `Reminder not sent: ${res.notification.error}`,
        bad: !res.notification.sent,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send the reminder.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <h2 id="mTitle">Set reminders</h2>
      <p className="m-sub">
        For <b>{learner.name}</b>, {ordinal(lesson.class_no)} class on {longDate(localDate(lesson.starts_at, tz))} at {timeStr(lesson.starts_at, tz)}.
      </p>
      <fieldset className="field">
        <legend>When should they be reminded?</legend>
        <div className="opts">
          {REMINDERS.map((o) => {
            const at = reminderAt(o.key, lesson.starts_at, tz);
            const existing = item.reminders.find((r) => r.key === o.key && r.status !== 'cancelled');
            const sent = existing && (existing.status === 'sent' || existing.status === 'delivered');
            const past = Date.parse(at) <= now;
            const checked = keys.includes(o.key);
            const off = (past && !checked) || !!sent;
            return (
              <label className={`opt${off ? ' off' : ''}`} key={o.key}>
                <input
                  type="checkbox"
                  checked={checked || !!sent}
                  disabled={off}
                  onChange={(e) => setKeys(e.target.checked ? [...keys, o.key] : keys.filter((k) => k !== o.key))}
                />
                <span>
                  <b>{o.label}</b>
                  <small>
                    {sent
                      ? `Sent ${timeStr(existing!.sent_at ?? at, tz)}`
                      : past && !checked
                        ? 'Too late for this class'
                        : `${shortDate(localDate(at, tz))}, ${timeStr(at, tz)}`}
                  </small>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <p className="m-sub">Reminders go by WhatsApp, with Confirm / Reschedule / Cancel buttons.</p>
      {automatic.length > 0 && (
        <>
          <h3 className="sec">Automatic reminders</h3>
          <ReminderList reminders={automatic} tz={tz} />
        </>
      )}
      {!learner.window_open && <WindowWarning learner={learner} />}
      <ErrorBox text={error} />
      <div className="m-foot">
        <button className="btn btn-ghost" onClick={onClose}>
          Close
        </button>
        <button className="btn btn-outline" onClick={sendNow} disabled={!!saving}>
          <Icon name="send" />
          {saving === 'now' ? 'Sending…' : 'Send a reminder now'}
        </button>
        <button className="btn btn-primary" onClick={save} disabled={!!saving}>
          {saving === 'save' ? 'Saving…' : 'Save reminders'}
        </button>
      </div>
    </>
  );
}

// -------------------------------------------------------
// Message
// -------------------------------------------------------

export function MessageModal({
  learner,
  board,
  onClose,
  onDone,
}: {
  learner: LearnerDTO;
  board: BoardDTO;
  onClose: () => void;
  onDone: (d: Done) => void;
}) {
  const f = firstName(learner.name);
  const draft = useMemo(() => {
    const test = learner.test_date
      ? `With your driving test on ${longDate(learner.test_date)}, ${learner.priority === 'Low' ? 'there is plenty of time, but it helps to start early. ' : 'it would be good to get lessons booked soon. '}`
      : '';
    if (learner.stage.kind === 'enquiry') {
      return `Hi ${f}, thanks for getting in touch with ${board.school_name} about driving lessons. ${test}I'm just checking the diary and will confirm your first lesson shortly.`;
    }
    return `Hi ${f}, thanks for your lesson${learner.stage.completed > 1 ? 's' : ''} so far. Would you like to book your next lesson? ${learner.test_date ? `Your test is on ${longDate(learner.test_date)}, so it is worth keeping the practice regular.` : ''}`.trim();
  }, [board.school_name, f, learner]);
  const [text, setText] = useState(draft);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    setSending(true);
    setError(null);
    try {
      const res = await reportsApi.message(learner.id, text);
      if (!res.notification.sent) {
        setError(res.notification.error ?? 'The message was not sent.');
        return;
      }
      onDone({ message: res.notification.demo ? `Demo mode: message to ${f} logged, not sent.` : `Message sent to ${f} on WhatsApp.` });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send the message.');
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <h2 id="mTitle">Message to {f}</h2>
      <p className="m-sub">Edit the message if you like, then send it on WhatsApp. It also appears in the Inbox.</p>
      {!learner.window_open && <WindowWarning learner={learner} />}
      <div className="field">
        <label htmlFor="msgText">Your message</label>
        <textarea id="msgText" value={text} onChange={(e) => setText(e.target.value)} data-autofocus maxLength={4000} />
      </div>
      <ErrorBox text={error} />
      <div className="m-foot">
        <button className="btn btn-ghost" onClick={onClose}>
          Close
        </button>
        <button className="btn btn-primary" onClick={send} disabled={sending || !text.trim()}>
          <Icon name="send" />
          {sending ? 'Sending…' : 'Send on WhatsApp'}
        </button>
      </div>
    </>
  );
}

// -------------------------------------------------------
// Cancel
// -------------------------------------------------------

export function CancelModal({
  item,
  board,
  onClose,
  onDone,
}: {
  item: ActiveItemDTO;
  board: BoardDTO;
  onClose: () => void;
  onDone: (d: Done) => void;
}) {
  const tz = board.timezone;
  const { lesson, learner } = item;
  const [reason, setReason] = useState('');
  const [notify, setNotify] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cancel = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await reportsApi.cancel(lesson.id, reason.trim() || null, notify);
      onDone({
        message: `Lesson cancelled for ${learner.name}.` + notifyText(res.notification, firstName(learner.name)),
        bad: res.notification.attempted && !res.notification.sent,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not cancel the lesson.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <h2 id="mTitle">Cancel this lesson?</h2>
      <p className="m-sub">
        <b>{learner.name}</b>, {ordinal(lesson.class_no)} class on {longDate(localDate(lesson.starts_at, tz))}, {timeStr(lesson.starts_at, tz)} to{' '}
        {timeStr(lesson.ends_at, tz)}. The time becomes free in the diary.
      </p>
      <div className="field">
        <label htmlFor="cxReason">Message to the learner (optional)</label>
        <textarea
          id="cxReason"
          style={{ minHeight: 100 }}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. Sorry, my car is in the garage that day."
          data-autofocus
          maxLength={500}
        />
      </div>
      <NotifyTick value={notify} onChange={setNotify} learner={learner} what="that it's cancelled" />
      <ErrorBox text={error} />
      <div className="m-foot">
        <button className="btn btn-ghost" onClick={onClose}>
          Keep lesson
        </button>
        <button className="btn btn-danger" onClick={cancel} disabled={saving}>
          <Icon name="ban" />
          {saving ? 'Cancelling…' : 'Cancel lesson'}
        </button>
      </div>
    </>
  );
}

// -------------------------------------------------------
// Booking details (from the diary)
// -------------------------------------------------------

export type LessonAction = 'cancel' | 'reschedule' | 'remind' | 'reminders' | 'next' | 'learner' | 'finished';

export function LessonDetails({
  item,
  board,
  onAction,
  onClose,
  busy,
  finishBusy = false,
}: {
  item: ActiveItemDTO;
  board: BoardDTO;
  onAction: (a: LessonAction) => void;
  onClose: () => void;
  busy: boolean;
  finishBusy?: boolean;
}) {
  const tz = board.timezone;
  const now = useNow();
  const { lesson, learner } = item;
  const upcoming = Date.parse(lesson.ends_at) > now && !['completed', 'no_show', 'cancelled', 'rescheduled'].includes(lesson.status);
  const finished = lesson.status === 'completed';
  // Can be ticked off once it has started (a no-show can be corrected)
  const canFinish =
    finished ||
    (Date.parse(lesson.starts_at) <= now && ['scheduled', 'reminder_sent', 'confirmed', 'reschedule_requested', 'no_show'].includes(lesson.status));
  const statusText: Record<string, string> = {
    scheduled: 'Booked',
    confirmed: 'Confirmed',
    reminder_sent: 'Reminder sent, waiting for reply',
    pending_approval: 'Waiting for approval',
    reschedule_requested: 'Learner asked to reschedule',
    completed: 'Class finished',
    no_show: 'No-show',
  };
  return (
    <>
      <h2 id="mTitle">{learner.name}</h2>
      <p className="m-sub">
        <b>
          {longDate(localDate(lesson.starts_at, tz))}, {timeStr(lesson.starts_at, tz)} to {timeStr(lesson.ends_at, tz)}
        </b>{' '}
        with {lesson.instructor_name}
      </p>
      <div className="p-pills detail">
        <span className="pill pill-stage">
          {ordinal(lesson.class_no)} class · {lessonTypeLabel(String(lesson.lesson_type))}
        </span>
        <span className={`pill pill-${learner.priority.toLowerCase()}`}>
          <i />
          {learner.priority} priority
        </span>
        <span
          className={`pill ${
            finished ? 'pill-done' : lesson.status === 'reschedule_requested' ? 'pill-flag' : lesson.status === 'no_show' ? 'pill-noshow' : 'pill-ok'
          }`}
        >
          {finished && <Icon name="check" />}
          {statusText[lesson.status] ?? lesson.status}
        </span>
      </div>
      <dl className="answers detail">
        <div>
          <dt>Driving test</dt>
          <dd>{learner.test_date ? `${shortDate(learner.test_date)} (${learner.days_to_test! >= 0 ? `in ${learner.days_to_test} days` : 'passed'})` : 'Not booked'}</dd>
        </div>
        <div>
          <dt>Car</dt>
          <dd className={learner.transmission ? '' : 'na'}>{learner.transmission ? (learner.transmission === 'automatic' ? 'Automatic' : 'Manual') : 'Not asked yet'}</dd>
        </div>
        <div>
          <dt>Area</dt>
          <dd className={learner.postcode ? '' : 'na'}>{learner.postcode ?? 'Not asked yet'}</dd>
        </div>
        <div>
          <dt>Next lesson</dt>
          <dd className={item.next_booked ? '' : 'na'}>
            {item.next_booked ? `${shortDate(localDate(item.next_booked.starts_at, tz))}, ${timeStr(item.next_booked.starts_at, tz)}` : 'Not booked yet'}
          </dd>
        </div>
      </dl>
      <h3 className="sec">Reminders</h3>
      <ReminderList reminders={item.reminders} tz={tz} />
      <div className="m-foot">
        {canFinish && (
          <button
            className="btn btn-review btn-finish m-foot-left"
            aria-pressed={finished}
            onClick={() => onAction('finished')}
            disabled={finishBusy}
            title={finished ? 'Click to mark as not finished' : 'Mark this class as finished'}
          >
            <Icon name="check" />
            {finished ? 'Class finished' : 'Mark class finished'}
          </button>
        )}
        <button className="btn btn-ghost" onClick={() => onAction('learner')}>
          <Icon name="user" />
          Learner summary
        </button>
        {upcoming && (
          <>
            <button className="btn btn-danger-outline" onClick={() => onAction('cancel')} disabled={busy}>
              <Icon name="ban" />
              Cancel booking
            </button>
            <button className="btn btn-outline" onClick={() => onAction('reschedule')} disabled={busy}>
              <Icon name="move" />
              Reschedule
            </button>
            <button className="btn btn-outline" onClick={() => onAction('remind')} disabled={busy}>
              <Icon name="bell" />
              {busy ? 'Sending…' : 'Send reminder'}
            </button>
          </>
        )}
        <button className="btn btn-primary" onClick={() => onAction('next')}>
          <Icon name="calplus" />
          Book next class
        </button>
      </div>
      <button className="sr-only" onClick={onClose}>
        Close
      </button>
    </>
  );
}

// -------------------------------------------------------
// My availability (from the diary): normal hours, not working, or
// different hours, plus times they can't do — for one day or a run.
// Saved as an override that the diary, booking checks, AI booking and
// the WhatsApp agent all use.
// -------------------------------------------------------

type DiaryInstructor = CalendarDTO['instructors'][number];
type AvailMode = 'normal' | 'off' | 'custom';

function weekdayName(dateIso: string): string {
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'UTC' }).format(new Date(`${dateIso}T12:00:00Z`));
}

export function AvailabilityModal({
  instructor,
  date,
  board,
  onClose,
  onDone,
}: {
  instructor: DiaryInstructor;
  date: string;
  board: BoardDTO;
  onClose: () => void;
  onDone: (d: Done) => void;
}) {
  const tz = board.timezone;
  const { plan, normal } = instructor;
  const startMode: AvailMode = !plan.custom
    ? 'normal'
    : !plan.open
      ? 'off'
      : normal && plan.start === normal.start && plan.end === normal.end
        ? 'normal'
        : 'custom';
  const [mode, setMode] = useState<AvailMode>(startMode);
  const [start, setStart] = useState(plan.open && plan.start ? plan.start : normal?.start ?? '09:00');
  const [end, setEnd] = useState(plan.open && plan.end ? plan.end : normal?.end ?? '17:00');
  const [blocks, setBlocks] = useState<Array<{ start: string; end: string }>>(plan.open ? plan.breaks : []);
  const [note, setNote] = useState(plan.custom ? plan.reason ?? '' : '');
  const [repeat, setRepeat] = useState(false);
  const [until, setUntil] = useState(addDays(date, 6));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<AvailabilityConflictDTO[] | null>(null);

  // Any change means the clash check has to run again
  const touch = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setConflicts(null);
    setError(null);
  };

  const day = weekdayName(date);
  const normalText = normal ? `${normal.start} to ${normal.end}` : 'not working';
  const working = mode === 'custom' || (mode === 'normal' && !!normal);
  const lastDay = repeat ? until : date;
  const dayCount = daysBetween(date, lastDay) + 1;

  const save = async (force = false) => {
    setSaving(true);
    setError(null);
    try {
      const res = await reportsApi.setAvailability({
        instructor_id: instructor.id,
        from: date,
        to: lastDay,
        mode,
        start: mode === 'custom' ? start : null,
        end: mode === 'custom' ? end : null,
        blocks: working ? blocks.filter((b) => b.start && b.end) : [],
        note: note.trim() || null,
        force,
      });
      const span = res.days === 1 ? longDate(res.from) : `${res.days} days, ${shortDate(res.from)} to ${shortDate(res.to)}`;
      const left = res.conflicts.length;
      onDone({
        message:
          `Availability saved for ${span}.` +
          (left ? ` ${left === 1 ? '1 booked lesson still needs' : `${left} booked lessons still need`} moving or cancelling.` : ''),
        bad: left > 0,
      });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.body.code === 'conflicts') {
        setConflicts((e.body.conflicts as AvailabilityConflictDTO[]) ?? []);
      } else {
        setError(e instanceof Error ? e.message : 'Could not save your availability.');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <h2 id="mTitle">Your availability</h2>
      <p className="m-sub">
        <b>{instructor.name}</b>, {longDate(date)}. Normally {normalText} on {day}s.
      </p>

      <fieldset className="field">
        <legend>On this day</legend>
        <div className="opts" role="radiogroup">
          <label className="opt">
            <input type="radio" name="avMode" checked={mode === 'normal'} onChange={() => touch(setMode)('normal')} data-autofocus={mode === 'normal' || undefined} />
            <span>
              <b>Normal hours</b>
              <small>{normal ? `${normal.start} to ${normal.end}` : `You don't normally work on ${day}s`}</small>
            </span>
          </label>
          <label className="opt">
            <input type="radio" name="avMode" checked={mode === 'off'} onChange={() => touch(setMode)('off')} data-autofocus={mode === 'off' || undefined} />
            <span>
              <b>Not working</b>
              <small>Day off, holiday, or not available at all</small>
            </span>
          </label>
          <label className="opt">
            <input type="radio" name="avMode" checked={mode === 'custom'} onChange={() => touch(setMode)('custom')} data-autofocus={mode === 'custom' || undefined} />
            <span>
              <b>Different hours</b>
              <small>Start later, finish earlier, or work a day you normally don&apos;t</small>
            </span>
          </label>
        </div>
      </fieldset>

      {mode === 'custom' && (
        <div className="row2">
          <div className="field">
            <label htmlFor="avStart">Start</label>
            <input id="avStart" type="time" step={60} value={start} onChange={(e) => touch(setStart)(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="avEnd">Finish</label>
            <input id="avEnd" type="time" step={60} value={end} onChange={(e) => touch(setEnd)(e.target.value)} />
          </div>
        </div>
      )}

      {working && (
        <fieldset className="field">
          <legend>Times you can&apos;t do</legend>
          <span className="hint">Lunch, an appointment, school run… Nothing gets booked in these.</span>
          {blocks.map((b, i) => (
            <div className="block-row" key={i}>
              <input
                type="time"
                step={60}
                aria-label={`From (time ${i + 1})`}
                value={b.start}
                onChange={(e) => touch(setBlocks)(blocks.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))}
              />
              <span aria-hidden="true">to</span>
              <input
                type="time"
                step={60}
                aria-label={`Until (time ${i + 1})`}
                value={b.end}
                onChange={(e) => touch(setBlocks)(blocks.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))}
              />
              <button type="button" className="icon-btn" aria-label={`Remove time ${i + 1}`} onClick={() => touch(setBlocks)(blocks.filter((_, j) => j !== i))}>
                <Icon name="x" />
              </button>
            </div>
          ))}
          {blocks.length < 8 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm add-block"
              onClick={() => touch(setBlocks)([...blocks, { start: '13:00', end: '14:00' }])}
            >
              <Icon name="calplus" />
              Add a time you can&apos;t do
            </button>
          )}
        </fieldset>
      )}

      <div className="field">
        <label htmlFor="avNote">Note (optional)</label>
        <input
          id="avNote"
          className="text-in"
          type="text"
          maxLength={120}
          value={note}
          placeholder={mode === 'off' ? 'e.g. Holiday' : 'e.g. Dentist at 2'}
          onChange={(e) => touch(setNote)(e.target.value)}
        />
        <span className="hint">Shown in your diary.</span>
      </div>

      <fieldset className="field">
        <legend>Which days</legend>
        <div className="chips">
          <label className="chip">
            <input type="radio" name="avRepeat" checked={!repeat} onChange={() => touch(setRepeat)(false)} />
            <span>Just {shortDate(date)}</span>
          </label>
          <label className="chip">
            <input type="radio" name="avRepeat" checked={repeat} onChange={() => touch(setRepeat)(true)} />
            <span>Every day until…</span>
          </label>
        </div>
        {repeat && (
          <>
            <input
              type="date"
              aria-label="Last day"
              min={date}
              max={addDays(date, 91)}
              value={until}
              onChange={(e) => touch(setUntil)(e.target.value || date)}
            />
            <span className="hint">
              {dayCount} days, {shortDate(date)} to {shortDate(lastDay)}.
              {mode === 'normal' ? ' Each day keeps its own usual hours.' : ''}
            </span>
          </>
        )}
      </fieldset>

      {conflicts && conflicts.length > 0 && (
        <div className="check warn" role="alert">
          <Icon name="warn" />
          <span>
            {conflicts.length === 1 ? 'This booked lesson falls outside these hours:' : 'These booked lessons fall outside these hours:'}
            <ul>
              {conflicts.map((c) => (
                <li key={c.lesson_id}>
                  {c.learner_name}, {shortDate(localDate(c.starts_at, tz))} {timeStr(c.starts_at, tz)} to {timeStr(c.ends_at, tz)}
                </li>
              ))}
            </ul>
            They stay booked. Save anyway, then move or cancel them from the diary.
          </span>
        </div>
      )}
      <ErrorBox text={error} />

      <div className="m-foot">
        <button className="btn btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" onClick={() => save(!!conflicts?.length)} disabled={saving}>
          <Icon name="check" />
          {saving ? 'Saving…' : conflicts?.length ? 'Save anyway' : 'Save'}
        </button>
      </div>
    </>
  );
}
