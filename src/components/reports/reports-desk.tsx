'use client';

// ============================================================
// Reports (Learner Desk) — the instructor's page.
//
//   Diary            dates across, time down; click a booking for details
//   Daily Prospective Learners   who got in touch (last 7 days), most urgent first
//   Active Learners              lessons in the next 7 days
//
// Everything is live: bookings, cancellations, reschedules, reminders and
// messages are saved in the database and sent to the learner on WhatsApp.
// ============================================================

import './reports.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ActiveItemDTO, BoardDTO, CalendarDTO, LearnerDTO, LessonBrief } from '@/lib/driving/reports/dto';
import type { BookingSystem } from '@/lib/driving/types';
import { Icon, PlateLogo } from './icons';
import { reportsApi } from './api';
import { addDays, dayNum, daysBetween, initials, localDate, longDate, ordinal, shortDate, timeStr, weekday3 } from './format';
import { DayCalendar } from './day-calendar';
import { LearnerPanel, PriorityPill, StagePill, type PanelAction } from './learner-panel';
import {
  AiBookingModal,
  AvailabilityModal,
  CancelModal,
  LessonDetails,
  ManualBookingModal,
  MessageModal,
  RemindersModal,
  type Done,
  type LessonAction,
  type ManualMode,
} from './modals';

type Tab = 'prospective' | 'active';
const RANK = { High: 0, Medium: 1, Low: 2 } as const;
const REFRESH_MS = 30_000;

type ModalState =
  | { kind: 'manual'; mode: ManualMode; learnerId: string; lessonId?: string | null }
  | { kind: 'ai'; learnerId: string }
  | { kind: 'message'; learnerId: string }
  | { kind: 'reminders'; lessonId: string }
  | { kind: 'cancel'; lessonId: string }
  | { kind: 'lesson'; lessonId: string }
  | { kind: 'hours'; instructorId: string; date: string };

interface Toast {
  id: number;
  text: string;
  bad?: boolean;
}

export function ReportsDesk({ fontClassName }: { fontClassName?: string }) {
  const [board, setBoard] = useState<BoardDTO | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [calendar, setCalendar] = useState<CalendarDTO | null>(null);
  const [calLoading, setCalLoading] = useState(false);
  const [calDate, setCalDate] = useState<string | null>(null);
  const [stripFrom, setStripFrom] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('prospective');
  const [dayFor, setDayFor] = useState<Record<Tab, string | null>>({ prospective: null, active: null });
  // First day of each tab's 7-day window (null = the default: last 7 days / next 7 days)
  const [windowFrom, setWindowFrom] = useState<Record<Tab, string | null>>({ prospective: null, active: null });
  const [panel, setPanel] = useState<{ learnerId: string; lessonId: string | null } | null>(null);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [animateKey, setAnimateKey] = useState(0);
  const [portalEl, setPortalEl] = useState<HTMLElement | null>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);

  useEffect(() => setPortalEl(document.body), []);

  // ---------------- toasts ----------------
  const toast = useCallback((text: string, bad = false) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, bad }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), bad ? 8000 : 5000);
  }, []);

  // ---------------- data ----------------
  const loadBoard = useCallback(async () => {
    try {
      const b = await reportsApi.board({ prospectFrom: windowFrom.prospective, activeFrom: windowFrom.active });
      setBoard(b);
      setBoardError(null);
      setCalDate((d) => d ?? b.today);
      setStripFrom((f) => f ?? addDays(b.today, -3));
      setDayFor((d) => ({ prospective: d.prospective ?? b.today, active: d.active ?? b.today }));
    } catch (e) {
      setBoardError(e instanceof Error ? e.message : 'Could not load Reports.');
    }
  }, [windowFrom]);

  const loadCalendar = useCallback(async () => {
    if (!calDate || !stripFrom) return;
    setCalLoading(true);
    try {
      setCalendar(await reportsApi.calendar(calDate, stripFrom, addDays(stripFrom, 20)));
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not load the diary.', true);
    } finally {
      setCalLoading(false);
    }
  }, [calDate, stripFrom, toast]);

  useEffect(() => {
    loadBoard();
  }, [loadBoard]);
  useEffect(() => {
    loadCalendar();
  }, [loadCalendar]);

  // Keep it live: refresh while the page is visible
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === 'visible' && !modal) {
        loadBoard();
        loadCalendar();
      }
    }, REFRESH_MS);
    return () => clearInterval(t);
  }, [loadBoard, loadCalendar, modal]);

  const refreshAll = useCallback(() => Promise.all([loadBoard(), loadCalendar()]), [loadBoard, loadCalendar]);

  // ---------------- lookups ----------------
  const learnersById = useMemo(() => {
    const m = new Map<string, LearnerDTO>();
    calendar?.items.forEach((i) => m.set(i.learner.id, i.learner));
    board?.active.forEach((i) => m.set(i.learner.id, i.learner));
    board?.prospects.forEach((p) => m.set(p.id, p));
    return m;
  }, [board, calendar]);

  const itemsByLesson = useMemo(() => {
    const m = new Map<string, ActiveItemDTO>();
    calendar?.items.forEach((i) => m.set(i.lesson.id, i));
    board?.active.forEach((i) => m.set(i.lesson.id, i));
    return m;
  }, [board, calendar]);

  /** An "item" for any upcoming lesson of a learner (built from the learner if it's outside the loaded range). */
  const itemFor = useCallback(
    (lessonId: string | null | undefined): ActiveItemDTO | null => {
      if (!lessonId) return null;
      const known = itemsByLesson.get(lessonId);
      if (known) return known;
      for (const l of learnersById.values()) {
        const lesson = l.upcoming.find((u) => u.id === lessonId);
        if (lesson) {
          const idx = l.upcoming.indexOf(lesson);
          return {
            lesson: { ...lesson, class_no: l.stage.completed + idx + 1 },
            learner: l,
            reminders: [],
            next_booked: l.upcoming[idx + 1] ?? null,
          };
        }
      }
      return null;
    },
    [itemsByLesson, learnersById],
  );

  // ---------------- panel & modal ----------------
  const openPanel = (learnerId: string, lessonId: string | null) => {
    lastFocus.current = document.activeElement as HTMLElement;
    setPanel({ learnerId, lessonId });
  };
  const closePanel = useCallback(() => {
    setPanel(null);
    setTimeout(() => lastFocus.current?.focus?.(), 50);
  }, []);
  const openModal = (m: ModalState) => setModal(m);
  const closeModal = useCallback(() => setModal(null), []);

  // Focus: the panel's close button, or the modal's first field
  useEffect(() => {
    if (panel && !modal) requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>('.close')?.focus());
  }, [panel, modal]);
  useEffect(() => {
    if (!modal) return;
    requestAnimationFrame(() => {
      const el =
        modalRef.current?.querySelector<HTMLElement>('[data-autofocus]') ??
        modalRef.current?.querySelector<HTMLElement>('input:not([disabled]),select,textarea,button');
      el?.focus();
    });
  }, [modal]);

  // Escape closes the top layer; Tab stays inside it
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (modal) closeModal();
        else if (panel) closePanel();
        return;
      }
      if (e.key !== 'Tab') return;
      const top = modal ? modalRef.current : panel ? panelRef.current : null;
      if (!top) return;
      const f = Array.from(top.querySelectorAll<HTMLElement>('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')).filter(
        (x) => !(x as HTMLButtonElement).disabled && x.offsetParent !== null,
      );
      if (!f.length) return;
      const a = f[0];
      const z = f[f.length - 1];
      if (e.shiftKey && document.activeElement === a) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && document.activeElement === z) {
        e.preventDefault();
        a.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [modal, panel, closeModal, closePanel]);

  useEffect(() => {
    const lock = !!panel || !!modal;
    document.body.style.overflow = lock ? 'hidden' : '';
    return () => {
      document.body.style.overflow = '';
    };
  }, [panel, modal]);

  // #active / #prospective in the URL picks the tab (like the original page)
  useEffect(() => {
    const fromHash = () => {
      const h = window.location.hash.replace('#', '');
      if (h === 'active' || h === 'prospective') setTab(h);
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    return () => window.removeEventListener('hashchange', fromHash);
  }, []);

  const switchTab = (t: Tab) => {
    if (t === tab) return;
    setPanel(null);
    setModal(null);
    setTab(t);
    setAnimateKey((k) => k + 1);
    try {
      history.replaceState(null, '', `#${t}`);
    } catch {
      /* ignore */
    }
  };

  // ---------------- actions ----------------
  const done = (d: Done) => {
    closeModal();
    toast(d.message, d.bad);
    refreshAll();
  };

  const toggleReview = async (learner: LearnerDTO) => {
    const next = !learner.reviewed_at;
    setBusy('review');
    try {
      await reportsApi.review(learner.id, next);
      toast(next ? `${learner.name} marked as reviewed.` : `${learner.name} marked as not reviewed.`);
      await loadBoard();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not update.', true);
    } finally {
      setBusy(null);
    }
  };

  const toggleFinished = async (lesson: LessonBrief, learnerName: string, classNo: number) => {
    const next = lesson.status !== 'completed';
    setBusy('finish');
    try {
      await reportsApi.setFinished(lesson.id, next);
      toast(next ? `${ordinal(classNo)} class marked as finished for ${learnerName}.` : `${ordinal(classNo)} class for ${learnerName} marked as not finished.`);
      refreshAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not update the class.', true);
    } finally {
      setBusy(null);
    }
  };

  const remindNow = async (item: ActiveItemDTO) => {
    setBusy('remind');
    try {
      const res = await reportsApi.remindNow(item.lesson.id);
      toast(
        res.notification.sent
          ? `Reminder sent to ${item.learner.name}${res.notification.demo ? ' (demo mode: logged, not sent)' : ''}.`
          : `Reminder not sent: ${res.notification.error}`,
        !res.notification.sent,
      );
      refreshAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not send the reminder.', true);
    } finally {
      setBusy(null);
    }
  };

  const onPanelAction = (a: PanelAction, lesson?: LessonBrief) => {
    if (!panel) return;
    const learner = learnersById.get(panel.learnerId);
    if (!learner) return;
    if (a === 'review') return void toggleReview(learner);
    if (a === 'ai') return openModal({ kind: 'ai', learnerId: learner.id });
    if (a === 'manual') return openModal({ kind: 'manual', mode: 'book', learnerId: learner.id });
    if (a === 'message') return openModal({ kind: 'message', learnerId: learner.id });
    if (a === 'next') return openModal({ kind: 'manual', mode: 'next', learnerId: learner.id, lessonId: lesson?.id ?? null });
    if (!lesson) return;
    if (a === 'reschedule') return openModal({ kind: 'manual', mode: 'reschedule', learnerId: learner.id, lessonId: lesson.id });
    if (a === 'cancel') return openModal({ kind: 'cancel', lessonId: lesson.id });
    if (a === 'reminders') return openModal({ kind: 'reminders', lessonId: lesson.id });
    if (a === 'finished') {
      const it = board?.active.find((x) => x.lesson.id === lesson.id);
      return void toggleFinished(lesson, learner.name, it?.lesson.class_no ?? 1);
    }
  };

  const onLessonAction = (item: ActiveItemDTO, a: LessonAction) => {
    if (a === 'learner') {
      setModal(null);
      openPanel(item.learner.id, board?.active.some((x) => x.lesson.id === item.lesson.id) ? item.lesson.id : null);
      return;
    }
    if (a === 'remind') return void remindNow(item);
    if (a === 'finished') return void toggleFinished(item.lesson, item.learner.name, item.lesson.class_no);
    if (a === 'cancel') return openModal({ kind: 'cancel', lessonId: item.lesson.id });
    if (a === 'reschedule') return openModal({ kind: 'manual', mode: 'reschedule', learnerId: item.learner.id, lessonId: item.lesson.id });
    if (a === 'reminders') return openModal({ kind: 'reminders', lessonId: item.lesson.id });
    if (a === 'next') {
      const last = item.learner.upcoming[item.learner.upcoming.length - 1];
      return openModal({ kind: 'manual', mode: 'next', learnerId: item.learner.id, lessonId: last?.id ?? item.lesson.id });
    }
  };

  const setBookingSystem = async (b: BookingSystem) => {
    if (!board || board.booking_system === b) return;
    setBusy('mode');
    try {
      await reportsApi.setBookingSystem(b);
      toast(
        b === 'instructor'
          ? 'Instructor booking is on: the WhatsApp agent now collects details and 3 preferred times, and you book from here.'
          : 'Agent booking is on: the WhatsApp agent books lessons itself again.',
      );
      await loadBoard();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not change the booking system.', true);
    } finally {
      setBusy(null);
    }
  };

  // ---------------- render ----------------
  const rootClass = `ld${fontClassName ? ` ${fontClassName}` : ''}`;

  if (!board) {
    return (
      <div className={rootClass} data-tab="prospective">
        <div className="wrap">
          {boardError ? (
            <div className="banner bad" role="alert">
              <Icon name="warn" />
              <span>
                {boardError}{' '}
                <button className="link" style={{ margin: 0, minHeight: 0 }} onClick={loadBoard}>
                  Try again
                </button>
              </span>
            </div>
          ) : (
            <div className="loading" aria-label="Loading Reports">
              <span />
              <span />
              <span />
            </div>
          )}
        </div>
      </div>
    );
  }

  const tz = board.timezone;
  const isP = tab === 'prospective';
  const defaultFrom = isP ? addDays(board.today, -6) : board.today;
  const latestFrom = isP ? defaultFrom : addDays(board.today, 364); // prospects can't run past today
  const tabFrom = windowFrom[tab] ?? (isP ? board.prospect_from : board.active_from);
  const strip = Array.from({ length: 7 }, (_, i) => addDays(tabFrom, i));
  const atDefault = tabFrom === defaultFrom;
  const canNext = tabFrom < latestFrom;
  const moveWindow = (days: number) => {
    let from = addDays(tabFrom, days);
    if (from > latestFrom) from = latestFrom;
    const shift = daysBetween(tabFrom, from);
    setWindowFrom((w) => ({ ...w, [tab]: from === defaultFrom ? null : from }));
    setDayFor((d) => ({ ...d, [tab]: addDays(d[tab] ?? board.today, shift) }));
  };
  const resetWindow = () => {
    setWindowFrom((w) => ({ ...w, [tab]: null }));
    setDayFor((d) => ({ ...d, [tab]: board.today }));
  };
  const windowCounts = (isP ? board.prospect_from : board.active_from) === tabFrom;
  const countFor = (d: string): number | null =>
    !windowCounts
      ? null // still loading this window
      : isP
        ? board.prospect_days.find((x) => x.date === d)?.count ?? 0
        : board.active_days.find((x) => x.date === d)?.count ?? 0;
  const selDay = dayFor[tab] ?? board.today;

  const prospectsOn = board.prospects
    .filter((p) => p.contacted_dates.includes(selDay))
    .sort((a, b) => {
      const r = RANK[a.priority] - RANK[b.priority];
      if (r) return r;
      const da = a.days_to_test ?? 9999;
      const db = b.days_to_test ?? 9999;
      if (da !== db) return da - db;
      return a.name.localeCompare(b.name);
    });
  const activeOn = board.active.filter((a) => localDate(a.lesson.starts_at, tz) === selDay);
  const finishedOn = activeOn.filter((a) => a.lesson.status === 'completed').length;
  const n = isP ? prospectsOn.length : activeOn.length;
  const notReviewed = board.prospects.filter((p) => !p.reviewed_at).length;

  const panelLearner = panel ? learnersById.get(panel.learnerId) ?? null : null;
  const panelItem = panel?.lessonId ? itemFor(panel.lessonId) : null;

  const modalLearner = modal && 'learnerId' in modal ? learnersById.get(modal.learnerId) ?? null : null;
  const modalItem = modal && 'lessonId' in modal ? itemFor(modal.lessonId ?? null) : null;

  const renderModal = () => {
    if (!modal) return null;
    switch (modal.kind) {
      case 'manual':
        return modalLearner ? (
          <ManualBookingModal
            key={`${modal.mode}-${modal.lessonId ?? ''}`}
            mode={modal.mode}
            learner={modalLearner}
            lesson={modalItem?.lesson ?? null}
            board={board}
            onClose={closeModal}
            onDone={done}
          />
        ) : null;
      case 'ai':
        return modalLearner ? (
          <AiBookingModal
            learner={modalLearner}
            board={board}
            onClose={closeModal}
            onDone={done}
            onManual={() => setModal({ kind: 'manual', mode: 'book', learnerId: modalLearner.id })}
          />
        ) : null;
      case 'message':
        return modalLearner ? <MessageModal learner={modalLearner} board={board} onClose={closeModal} onDone={done} /> : null;
      case 'reminders':
        return modalItem ? <RemindersModal item={modalItem} board={board} onClose={closeModal} onDone={done} /> : null;
      case 'cancel':
        return modalItem ? <CancelModal item={modalItem} board={board} onClose={closeModal} onDone={done} /> : null;
      case 'lesson':
        return modalItem ? (
          <LessonDetails
            item={modalItem}
            board={board}
            busy={busy === 'remind'}
            finishBusy={busy === 'finish'}
            onClose={closeModal}
            onAction={(a) => onLessonAction(modalItem, a)}
          />
        ) : null;
      case 'hours': {
        const inst = calendar?.date === modal.date ? calendar.instructors.find((i) => i.id === modal.instructorId) : null;
        return inst ? <AvailabilityModal key={`${inst.id}-${modal.date}`} instructor={inst} date={modal.date} board={board} onClose={closeModal} onDone={done} /> : null;
      }
    }
  };

  const layers = (
    <div className={`${rootClass} ld-portal`} data-tab={panelItem ? 'active' : tab}>
      <div className={`scrim${panel ? ' on' : ''}`} onClick={closePanel} />
      <div ref={panelRef}>
        <LearnerPanel
          board={board}
          learner={panelLearner}
          item={panelItem}
          open={!!panel && !!panelLearner}
          reviewBusy={busy === 'review'}
          finishBusy={busy === 'finish'}
          onClose={closePanel}
          onAction={onPanelAction}
          onOpenLesson={(l) => openModal({ kind: 'lesson', lessonId: l.id })}
        />
      </div>
      <div
        className={`mwrap${modal ? ' on' : ''}`}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) closeModal();
        }}
      >
        <div className="modal" ref={modalRef} role="dialog" aria-modal="true" aria-labelledby="mTitle">
          {modal && (
            <button className="m-x" onClick={closeModal} aria-label="Close">
              <Icon name="x" />
            </button>
          )}
          {renderModal()}
        </div>
      </div>
      <div className="toasts" aria-live="polite">
        {toasts.slice(-2).map((t) => (
          <div key={t.id} className={`toast${t.bad ? ' bad' : ''}`}>
            <Icon name={t.bad ? 'warn' : 'check'} />
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </div>
  );

  return (
    <div className={rootClass} data-tab={tab}>
      <header className="bar" inert={!!panel || !!modal || undefined}>
        <div className="bar-in">
          <div className="brand">
            <PlateLogo />
            <span>Reports</span>
          </div>
          <div className="bar-right">
            <div>
              <div className="mode-label" id="modeLabel">
                Who books lessons
              </div>
              <div className="mode" role="group" aria-labelledby="modeLabel">
                <button aria-pressed={board.booking_system === 'instructor'} disabled={busy === 'mode'} onClick={() => setBookingSystem('instructor')}>
                  Instructor (Reports)
                </button>
                <button aria-pressed={board.booking_system === 'agent'} disabled={busy === 'mode'} onClick={() => setBookingSystem('agent')}>
                  WhatsApp agent
                </button>
              </div>
            </div>
            <p className="today">
              <span>Today</span>
              <b>{longDate(board.today)}</b>
            </p>
          </div>
        </div>
      </header>

      <div className="wrap" inert={!!panel || !!modal || undefined}>
        {board.demo_mode && (
          <div className="banner warn" role="note">
            <Icon name="warn" />
            <span>Demo mode is on: WhatsApp messages are written to the server log, not sent. Turn demo mode off to message learners for real.</span>
          </div>
        )}
        {board.booking_system === 'agent' && (
          <div className="banner info" role="note">
            <Icon name="spark" />
            <span>The WhatsApp agent is booking lessons itself. Switch to &quot;Instructor (Reports)&quot; above if you want to approve every booking here.</span>
          </div>
        )}


        <div className="tabs" role="tablist" aria-label="Choose a list">
          {(['prospective', 'active'] as Tab[]).map((t) => (
            <button
              key={t}
              className="tab"
              role="tab"
              id={`tab-${t}`}
              data-t={t}
              aria-controls="board"
              aria-selected={tab === t}
              tabIndex={tab === t ? 0 : -1}
              onClick={() => switchTab(t)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                  e.preventDefault();
                  const other = t === 'prospective' ? 'active' : 'prospective';
                  switchTab(other);
                  document.getElementById(`tab-${other}`)?.focus();
                }
              }}
            >
              <span className="tab-ic">
                <Icon name={t === 'prospective' ? 'userplus' : 'wheel'} />
              </span>
              <span>{t === 'prospective' ? 'Daily Prospective Learners' : 'Active Learners'}</span>
              <span className="count">{t === 'prospective' ? board.prospects.length : board.active.length}</span>
            </button>
          ))}
        </div>

        <main className="board swap" key={animateKey} id="board" role="tabpanel" aria-labelledby={`tab-${tab}`}>
          <div className="board-head">
            <p className="eyebrow">
              <Icon name="eye" />
              You are viewing
            </p>
            <h1>{isP ? 'Daily Prospective Learners' : 'Active Learners'}</h1>
            <p className="help">
              {isP
                ? `People who have contacted you. Pick a day to see who got in touch.${notReviewed ? ` ${notReviewed} not reviewed yet.` : ''}`
                : 'Learners having lessons with you. Pick a day to see who is booked in.'}
            </p>
          </div>
          <div className="strip">
            <p className="strip-note">
              <b>
                {atDefault ? (isP ? 'Last 7 days.' : 'Next 7 days.') : `${shortDate(strip[0])} to ${shortDate(strip[6])}.`}
              </b>{' '}
              {isP ? 'The number under each date is how many people got in touch.' : 'The number under each date is how many lessons you have.'}
              {!atDefault && (
                <button className="link back-link" onClick={resetWindow}>
                  {isP ? 'Back to the last 7 days' : 'Back to this week'}
                </button>
              )}
            </p>
            <div className="dates-row">
              <button className="strip-arrow" onClick={() => moveWindow(-7)} aria-label="Show the 7 days before">
                <Icon name="chevl" />
              </button>
            <div className="dates" role="tablist" aria-label="Pick a day">
              {strip.map((d, i) => {
                const c = countFor(d);
                const sel = d === selDay;
                const word =
                  c === null
                    ? 'loading'
                    : isP
                      ? c === 0
                        ? 'no enquiries'
                        : c === 1
                          ? '1 enquiry'
                          : `${c} enquiries`
                      : c === 0
                        ? 'no lessons'
                        : c === 1
                          ? '1 lesson'
                          : `${c} lessons`;
                return (
                  <button
                    key={d}
                    className="dchip enter"
                    style={{ ['--i' as string]: i }}
                    role="tab"
                    aria-selected={sel}
                    tabIndex={sel ? 0 : -1}
                    aria-label={`${longDate(d)}, ${word}`}
                    onClick={() => setDayFor((s) => ({ ...s, [tab]: d }))}
                    onKeyDown={(e) => {
                      const k = ['ArrowRight', 'ArrowLeft', 'Home', 'End'].indexOf(e.key);
                      if (k < 0) return;
                      e.preventDefault();
                      const idx = strip.indexOf(selDay);
                      const nextIdx = k === 0 ? Math.min(6, idx + 1) : k === 1 ? Math.max(0, idx - 1) : k === 2 ? 0 : 6;
                      setDayFor((s) => ({ ...s, [tab]: strip[nextIdx] }));
                      (e.currentTarget.parentElement?.children[nextIdx] as HTMLElement | undefined)?.focus();
                    }}
                  >
                    <span className={`dw${d === board.today ? ' is-today' : ''}`}>{d === board.today ? 'Today' : weekday3(d)}</span>
                    <span className="dn">{dayNum(d)}</span>
                    <span className={`dc${c === 0 ? ' zero' : ''}${c === null ? ' wait' : ''}`}>{c ?? '·'}</span>
                  </button>
                );
              })}
            </div>
              <button className="strip-arrow" onClick={() => moveWindow(7)} disabled={!canNext} aria-label="Show the next 7 days">
                <Icon name="chev" />
              </button>
            </div>
          </div>

          <div className="list-title">
            <h2>
              {longDate(selDay)}
              {selDay === board.today ? ' (today)' : ''}
            </h2>
            <span>
              {isP
                ? n === 0
                  ? 'Nobody got in touch on this day'
                  : n === 1
                    ? '1 person got in touch'
                    : `${n} people got in touch, most urgent first`
                : n === 0
                  ? 'No lessons booked on this day'
                  : `${n === 1 ? '1 lesson' : `${n} lessons`}${
                      finishedOn > 0 ? `, ${finishedOn === n ? (n === 1 ? 'finished' : 'all finished') : `${finishedOn} finished`}` : ''
                    }${n > 1 ? ', earliest first' : ''}`}
            </span>
          </div>
          {n > 0 && windowCounts && (
            <div className="cols">
              <span />
              <span>Name</span>
              <span className="cells">
                <span>{isP ? 'Stage' : 'Class'}</span>
                <span>{isP ? 'Priority' : 'Time and date'}</span>
              </span>
              <span />
            </div>
          )}
          <div className="list">
            {!windowCounts && (
              <div className="loading" aria-label="Loading these days">
                <span />
                <span />
                <span />
              </div>
            )}
            {n === 0 && windowCounts && (
              <div className="empty enter">
                <Icon name="cal" />
                <b>{isP ? 'Nobody contacted you on this day.' : 'No lessons are booked on this day.'}</b>
                <span>Pick another day above.</span>
              </div>
            )}
            {isP &&
              windowCounts &&
              prospectsOn.map((l, i) => (
                <ProspectRow key={l.id} learner={l} i={i} onOpen={() => openPanel(l.id, null)} />
              ))}
            {!isP && windowCounts && activeOn.map((it, i) => <ActiveRow key={it.lesson.id} item={it} i={i} tz={tz} onOpen={() => openPanel(it.learner.id, it.lesson.id)} />)}
          </div>
        </main>

        {calDate && (
          <DayCalendar
            data={calendar}
            date={calDate}
            loading={calLoading}
            onPickDate={setCalDate}
            onShift={(d) => {
              const next = addDays(calDate, d);
              setCalDate(next);
              setStripFrom(addDays(next, -3));
            }}
            onToday={() => {
              setCalDate(board.today);
              setStripFrom(addDays(board.today, -3));
            }}
            onOpen={(it) => openModal({ kind: 'lesson', lessonId: it.lesson.id })}
            onEditHours={(instructorId) => openModal({ kind: 'hours', instructorId, date: calDate })}
          />
        )}

        <p className="foot-note">
          Live data. Bookings, cancellations and reminders are saved and the learner is told on WhatsApp
          {board.demo_mode ? ' (in demo mode the messages are only logged)' : ''}. Updates every 30 seconds.
        </p>
      </div>

      {portalEl ? createPortal(layers, portalEl) : null}
    </div>
  );
}

// ---------------- rows ----------------

function ProspectRow({ learner: l, i, onOpen }: { learner: LearnerDTO; i: number; onOpen: () => void }) {
  const reviewed = !!l.reviewed_at;
  const label = `${l.name}, ${l.stage.label}, ${l.priority} priority${reviewed ? ', reviewed' : ', not reviewed yet'}. Open summary.`;
  return (
    <button className={`row enter${reviewed ? ' reviewed' : ' unreviewed'}`} style={{ ['--i' as string]: i }} onClick={onOpen} aria-label={label}>
      <span className="avatar" aria-hidden="true">
        {initials(l.name)}
        {reviewed && (
          <span className="tick">
            <Icon name="check" />
          </span>
        )}
      </span>
      <span className="who">
        <strong>{l.name}</strong>
        <small>
          <span>{l.postcode ?? 'Area not given'}</span>
          {reviewed ? (
            <span className="tag ok">
              <Icon name="check" />
              Reviewed
            </span>
          ) : (
            <span className="tag acc">Not reviewed</span>
          )}
          {l.attention_note && (
            <span className="tag warn">
              <Icon name="flag" />
              Needs a reply
            </span>
          )}
          {l.preferred_slots.length > 0 && (
            <span className="tag mute">
              {l.preferred_slots.length} preferred time{l.preferred_slots.length === 1 ? '' : 's'}
            </span>
          )}
        </small>
      </span>
      <span className="cells">
        <span>
          <StagePill learner={l} />
        </span>
        <span>
          <PriorityPill p={l.priority} />
        </span>
      </span>
      <Icon name="chev" className="chev" />
    </button>
  );
}

function ActiveRow({ item, i, tz, onOpen }: { item: ActiveItemDTO; i: number; tz: string; onOpen: () => void }) {
  const { lesson, learner } = item;
  const sent = item.reminders.filter((r) => r.status === 'sent' || r.status === 'delivered');
  const pending = item.reminders.filter((r) => r.status === 'pending');
  const failed = item.reminders.filter((r) => r.status === 'failed');
  const finished = lesson.status === 'completed';
  const noShow = lesson.status === 'no_show';
  const label = `${learner.name}, ${ordinal(lesson.class_no)} class, ${shortDate(localDate(lesson.starts_at, tz))} at ${timeStr(lesson.starts_at, tz)}. ${
    finished ? 'Class finished.' : noShow ? 'Marked as a no-show.' : sent.length ? 'Reminder sent.' : pending.length ? 'Reminder set.' : 'No reminder.'
  } ${item.next_booked ? 'Next lesson booked.' : 'No next lesson.'} Open summary.`;
  return (
    <button
      className={`row enter${finished ? ' finished' : ''}${noShow ? ' noshow' : ''}`}
      style={{ ['--i' as string]: i }}
      onClick={onOpen}
      aria-label={label}
    >
      <span className="avatar" aria-hidden="true">
        {finished ? <Icon name="check" /> : initials(learner.name)}
      </span>
      <span className="who">
        <strong>{learner.name}</strong>
        <small>
          <span>{learner.postcode ?? 'Area not given'}</span>
          {finished ? (
            <span className="tag done">
              <Icon name="check" />
              Class finished
            </span>
          ) : noShow ? (
            <span className="tag warn">No-show</span>
          ) : sent.length > 0 ? (
            <span className="tag ok">
              <Icon name="bell" />
              Reminder sent
            </span>
          ) : pending.length > 0 ? (
            <span className="tag acc">
              <Icon name="bell" />
              {pending.length === 1 ? 'Reminder set' : `${pending.length} reminders set`}
            </span>
          ) : (
            <span className="tag mute">No reminder</span>
          )}
          {failed.length > 0 && !finished && (
            <span className="tag bad">
              <Icon name="warn" />
              Reminder failed
            </span>
          )}
          {item.next_booked ? (
            <span className="tag ok">
              <Icon name="calplus" />
              Next lesson booked
            </span>
          ) : (
            <span className="tag mute">No next lesson</span>
          )}
          {lesson.status === 'reschedule_requested' && (
            <span className="tag warn">
              <Icon name="move" />
              Wants to reschedule
            </span>
          )}
        </small>
      </span>
      <span className="cells">
        <span>
          <span className="pill pill-stage">{ordinal(lesson.class_no)} class</span>
        </span>
        <span className="when">
          <b>{timeStr(lesson.starts_at, tz)}</b>
          <small>{shortDate(localDate(lesson.starts_at, tz))}</small>
        </span>
      </span>
      <Icon name="chev" className="chev" />
    </button>
  );
}
