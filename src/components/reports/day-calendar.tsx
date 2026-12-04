'use client';

// Reports — the diary: dates across the top, time running down.
// Pick a date to see every booking that day; click a booking for details.
// "Set hours" lets the instructor change their availability for the day
// (today or later); changed days are marked on the date strip.

import { useEffect, useMemo, useRef } from 'react';
import type { ActiveItemDTO, CalendarDTO } from '@/lib/driving/reports/dto';
import { Icon } from './icons';
import { dayNum, localHHMM, longDate, minutesOf, ordinal, relDay, timeStr, weekday3 } from './format';
import { lessonTypeLabel } from './modals';
import { useNow } from './use-now';

const PX_PER_MIN = 1; // 60px per hour

export function DayCalendar({
  data,
  date,
  loading,
  onPickDate,
  onShift,
  onToday,
  onOpen,
  onEditHours,
}: {
  data: CalendarDTO | null;
  date: string;
  loading: boolean;
  onPickDate: (d: string) => void;
  onShift: (days: number) => void;
  onToday: () => void;
  onOpen: (item: ActiveItemDTO) => void;
  /** Open the availability editor for this instructor on the shown day. */
  onEditHours: (instructorId: string) => void;
}) {
  const tz = data?.timezone ?? 'Europe/London';
  const now = useNow();
  const items = useMemo(() => data?.items ?? [], [data]);

  // Hours shown: at least 07:00–21:00, widened to fit working hours and lessons
  const { startMin, endMin } = useMemo(() => {
    let s = 7 * 60;
    let e = 21 * 60;
    for (const i of data?.instructors ?? []) {
      if (i.plan.open && i.plan.start && i.plan.end) {
        s = Math.min(s, minutesOf(i.plan.start));
        e = Math.max(e, minutesOf(i.plan.end));
      }
    }
    for (const it of items) {
      s = Math.min(s, minutesOf(localHHMM(it.lesson.starts_at, tz)));
      const endM = minutesOf(localHHMM(it.lesson.ends_at, tz)) || 24 * 60;
      e = Math.max(e, endM);
    }
    return { startMin: Math.floor(s / 60) * 60, endMin: Math.min(24 * 60, Math.ceil(e / 60) * 60) };
  }, [data, items, tz]);
  const height = (endMin - startMin) * PX_PER_MIN;
  const y = (hhmm: string) => (minutesOf(hhmm) - startMin) * PX_PER_MIN;

  // Scroll to the first booking (or the start of the working day) when the date changes
  const scroller = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!scroller.current || !data || data.date !== date) return;
    const firstLesson = items[0] ? minutesOf(localHHMM(items[0].lesson.starts_at, tz)) : null;
    const firstOpen = data.instructors.find((i) => i.plan.open)?.plan.start;
    const target = firstLesson ?? (firstOpen ? minutesOf(firstOpen) : 9 * 60);
    scroller.current.scrollTop = Math.max(0, (target - startMin - 30) * PX_PER_MIN);
  }, [data, date, items, startMin, tz]);
  useEffect(() => {
    const el = stripRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    el?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [date, data]);

  const isToday = data ? date === data.today : false;
  const nowTop = isToday ? y(localHHMM(now, tz)) : null;
  const hours: number[] = [];
  for (let m = startMin; m <= endMin; m += 60) hours.push(m);

  const count = items.filter((i) => !['completed', 'no_show'].includes(i.lesson.status)).length;
  const finishedCount = items.filter((i) => i.lesson.status === 'completed').length;

  return (
    <section className="cal" aria-labelledby="calTitle">
      <div className="cal-head">
        <h2 id="calTitle">
          <Icon name="cal" />
          Diary
        </h2>
        <div className="cal-nav">
          <button className="icon-btn" onClick={() => onShift(-7)} aria-label="Previous week">
            <Icon name="chevl" />
          </button>
          <button className="icon-btn" onClick={onToday}>
            Today
          </button>
          <button className="icon-btn" onClick={() => onShift(7)} aria-label="Next week">
            <Icon name="chev" />
          </button>
        </div>
      </div>

      <div className="cal-strip" ref={stripRef} role="tablist" aria-label="Pick a day in the diary">
        {(data?.days ?? []).map((d) => {
          const sel = d.date === date;
          const markText = d.mark === 'off' ? ', not working' : d.mark === 'changed' ? ', hours changed' : '';
          return (
            <button
              key={d.date}
              className={`dchip${d.mark !== 'normal' ? ` mark-${d.mark}` : ''}`}
              role="tab"
              aria-selected={sel}
              tabIndex={sel ? 0 : -1}
              aria-label={`${longDate(d.date)}, ${d.count === 0 ? 'no bookings' : d.count === 1 ? '1 booking' : `${d.count} bookings`}${markText}`}
              onClick={() => onPickDate(d.date)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                  e.preventDefault();
                  const days = data?.days ?? [];
                  const i = days.findIndex((x) => x.date === date) + (e.key === 'ArrowRight' ? 1 : -1);
                  if (days[i]) onPickDate(days[i].date);
                }
              }}
            >
              <span className="dw">{data && d.date === data.today ? 'Today' : weekday3(d.date)}</span>
              <span className="dn">{dayNum(d.date)}</span>
              <span className={`dc${d.count === 0 ? ' zero' : ''}`}>{d.count}</span>
              {d.mark === 'off' && <span className="dmark">Off</span>}
              {d.mark === 'changed' && <span className="ddot" aria-hidden="true" />}
            </button>
          );
        })}
      </div>

      <div className="cal-day-title">
        <h3>
          {longDate(date)}
          {data ? ` (${relDay(date, data.today)})` : ''}
        </h3>
        <span>
          {loading && !data
            ? 'Loading…'
            : count === 0 && finishedCount === 0
              ? 'No bookings on this day'
              : [
                  count === 1 ? '1 booking' : count > 1 ? `${count} bookings` : null,
                  finishedCount === 1 ? '1 class finished' : finishedCount > 1 ? `${finishedCount} classes finished` : null,
                ]
                  .filter(Boolean)
                  .join(', ') + '. Click one for details.'}
        </span>
      </div>

      <div className="cal-scroll" ref={scroller}>
        {!data ? (
          <div className="loading" aria-hidden="true">
            <span />
            <span />
          </div>
        ) : data.instructors.length === 0 ? (
          <div className="loading">
            <div className="empty">
              <Icon name="user" />
              <b>No instructors yet.</b>
              <span>Add an instructor to see the diary.</span>
            </div>
          </div>
        ) : (
          <div className="cal-grid">
            <div>
              <div className="cal-gutter-head" />
              <div className="cal-times" style={{ height }}>
                {hours.map((m) => (
                  <span key={m} className="cal-time" style={{ top: (m - startMin) * PX_PER_MIN }}>
                    {`${String(Math.floor(m / 60) % 24).padStart(2, '0')}:00`}
                  </span>
                ))}
              </div>
            </div>
            <div className="cal-cols">
              {data.instructors.map((inst) => {
                const mine = items.filter((it) => it.lesson.instructor_id === inst.id);
                const plan = inst.plan;
                const canEdit = date >= data.today;
                return (
                  <div key={inst.id}>
                    <div className="cal-colhead">
                      <span className="cal-who">
                        {inst.name}
                        <small>
                          {plan.open ? `${plan.start}–${plan.end}` : 'Not working'}
                          {plan.custom && <em className="changed"> · Changed{plan.reason ? `: ${plan.reason}` : ''}</em>}
                        </small>
                      </span>
                      {canEdit && (
                        <button className="icon-btn hours-btn" onClick={() => onEditHours(inst.id)} aria-label={`Set ${inst.name}'s hours for ${longDate(date)}`}>
                          <Icon name="pencil" />
                          <span>Set hours</span>
                        </button>
                      )}
                    </div>
                    <div className="cal-col" style={{ height, ['--hour' as string]: `${60 * PX_PER_MIN}px` }}>
                      {!plan.open && (
                        <>
                          <div className="cal-off" style={{ top: 0, height }} />
                          <div className="cal-dayoff">Not working{plan.reason ? `: ${plan.reason}` : ''}</div>
                        </>
                      )}
                      {plan.open && plan.start && plan.end && (
                        <>
                          {minutesOf(plan.start) > startMin && <div className="cal-off" style={{ top: 0, height: y(plan.start) }} />}
                          {minutesOf(plan.end) < endMin && <div className="cal-off" style={{ top: y(plan.end), height: height - y(plan.end) }} />}
                          {plan.breaks.map((b) => (
                            <div key={b.start} className="cal-break" style={{ top: y(b.start), height: (minutesOf(b.end) - minutesOf(b.start)) * PX_PER_MIN }}>
                              Not available
                            </div>
                          ))}
                        </>
                      )}
                      {mine.map((it) => {
                        const s = localHHMM(it.lesson.starts_at, tz);
                        const mins = Math.max(20, Math.round((Date.parse(it.lesson.ends_at) - Date.parse(it.lesson.starts_at)) / 60000));
                        const done = ['completed', 'no_show'].includes(it.lesson.status);
                        const finished = it.lesson.status === 'completed';
                        const flagged = it.lesson.status === 'reschedule_requested';
                        return (
                          <button
                            key={it.lesson.id}
                            className={`cal-ev p-${it.learner.priority.toLowerCase()}${done ? ' done' : ''}${flagged ? ' flag' : ''}`}
                            style={{ top: y(s), height: mins * PX_PER_MIN - 2 }}
                            onClick={() => onOpen(it)}
                            aria-label={`${it.learner.name}, ${timeStr(it.lesson.starts_at, tz)} to ${timeStr(it.lesson.ends_at, tz)}, ${ordinal(it.lesson.class_no)} class, ${it.learner.priority} priority${finished ? ', class finished' : it.lesson.status === 'no_show' ? ', no-show' : ''}. Open details.`}
                          >
                            <b>
                              {finished && <Icon name="check" />}
                              {it.learner.name}
                              {finished && <em className="ev-done"> Finished</em>}
                              {it.lesson.status === 'no_show' && <em className="ev-done"> No-show</em>}
                            </b>
                            <span>
                              {timeStr(it.lesson.starts_at, tz)}–{timeStr(it.lesson.ends_at, tz)}
                            </span>
                            {mins >= 45 && (
                              <span>
                                {ordinal(it.lesson.class_no)} class · {lessonTypeLabel(String(it.lesson.lesson_type))}
                                {flagged ? ' · wants to move' : ''}
                              </span>
                            )}
                          </button>
                        );
                      })}
                      {nowTop !== null && nowTop >= 0 && nowTop <= height && <div className="cal-now" style={{ top: nowTop }} aria-hidden="true" />}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
      <div className="cal-legend" aria-hidden="true">
        <span><i style={{ background: 'var(--high)' }} />High priority</span>
        <span><i style={{ background: 'var(--med)' }} />Medium</span>
        <span><i style={{ background: 'var(--low)' }} />Low</span>
        <span><i style={{ background: 'repeating-linear-gradient(135deg, var(--line-2) 0 3px, transparent 3px 6px)' }} />Not working / not available</span>
        <span><i className="legend-dot" />Hours changed</span>
      </div>
    </section>
  );
}
