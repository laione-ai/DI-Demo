'use client';

// Reports — the slide-over summary for one learner.
//   Prospects: all the answers from the WhatsApp chat, preferred dates/times,
//              AI booking / Manual booking / Send message, Review completed.
//   Active:    the class, reminders (and whether they've gone), next lesson,
//              Set reminders / Reschedule / Cancel / Book next class / Message.

import type { ActiveItemDTO, BoardDTO, LearnerDTO, LessonBrief } from '@/lib/driving/reports/dto';
import { Icon } from './icons';
import { useNow } from './use-now';
import { initials, localDate, longDate, ordinal, relDay, shortDate, timeStr, firstName } from './format';
import { lessonTypeLabel, ReminderList, WindowWarning } from './modals';

export type PanelAction =
  | 'ai'
  | 'manual'
  | 'message'
  | 'review'
  | 'next'
  | 'reschedule'
  | 'cancel'
  | 'reminders'
  | 'finished';

const LICENCE: Record<string, { text: string; sub: string; cls: string }> = {
  provisional: { text: 'Yes, provisional', sub: 'Ready for road lessons', cls: 'ok' },
  full: { text: 'Full licence', sub: 'Already passed; refresher or extra lessons', cls: 'ok' },
  applied: { text: 'Applied, waiting for it', sub: 'Road lessons can start once it arrives', cls: 'warn' },
  none: { text: 'Not yet', sub: 'They need to apply before any road lessons', cls: 'bad' },
};

function SumRow({ ic, label, value, sub, cls }: { ic: string; label: string; value: string; sub?: string | null; cls?: string }) {
  return (
    <div className="sum-row">
      <span className="sum-ic">
        <Icon name={ic} />
      </span>
      <div>
        <dt>{label}</dt>
        <dd className={cls}>
          {value}
          {sub ? <small>{sub}</small> : null}
        </dd>
      </div>
    </div>
  );
}

function testWhen(days: number | null): string {
  if (days === null) return 'not booked yet';
  if (days < 0) return `${-days} days ago`;
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  return `in ${days} days`;
}

export function PriorityPill({ p }: { p: 'High' | 'Medium' | 'Low' }) {
  return (
    <span className={`pill pill-${p.toLowerCase()}`}>
      <i />
      {p} priority
    </span>
  );
}

export function StagePill({ learner }: { learner: LearnerDTO }) {
  return learner.stage.kind === 'enquiry' ? (
    <span className="pill pill-enq">Enquiry only</span>
  ) : (
    <span className="pill pill-stage">{learner.stage.label}</span>
  );
}

function answer(v: string | number | null | undefined): { text: string; na: boolean } {
  if (v === null || v === undefined || v === '') return { text: 'Not asked yet', na: true };
  return { text: String(v), na: false };
}

export function LearnerPanel({
  board,
  learner,
  item,
  open,
  reviewBusy,
  finishBusy,
  onClose,
  onAction,
  onOpenLesson,
}: {
  board: BoardDTO;
  learner: LearnerDTO | null;
  /** Set when opened from the Active Learners tab (or the diary). */
  item: ActiveItemDTO | null;
  open: boolean;
  reviewBusy: boolean;
  finishBusy: boolean;
  onClose: () => void;
  onAction: (a: PanelAction, lesson?: LessonBrief) => void;
  onOpenLesson: (lesson: LessonBrief) => void;
}) {
  const now = useNow();
  if (!learner) return <aside className="panel" aria-hidden="true" />;
  const tz = board.timezone;
  const isActive = !!item;
  const lic = learner.licence_type ? LICENCE[learner.licence_type] : null;
  const reviewed = !!learner.reviewed_at;
  const nextUpcoming = learner.upcoming[0] ?? null;
  // A lesson that has already happened can't be cancelled, moved or reminded
  const lessonOver = !!item && (Date.parse(item.lesson.ends_at) <= now || ['completed', 'no_show'].includes(item.lesson.status));
  const lastUpcoming = learner.upcoming[learner.upcoming.length - 1] ?? null;

  // In the order the agent asks them
  const answers: Array<[string, { text: string; na: boolean }]> = [
    ['Language to continue in', answer(learner.language)],
    ['Full name (as on licence / passport)', answer(/^\+?[\d\s\-()]+$/.test(learner.name) ? null : learner.name)],
    ['Age', answer(learner.age)],
    ['Where they live', answer(learner.postcode)],
    ['Licence', answer(lic?.text)],
    ['Manual or automatic', answer(learner.transmission ? (learner.transmission === 'automatic' ? 'Automatic' : 'Manual') : null)],
    ['Driving experience so far', answer(learner.experience)],
    ['Goal', answer(learner.goal)],
    [
      'Driving test',
      answer(
        learner.test_date
          ? `${longDate(learner.test_date)} (${testWhen(learner.days_to_test)})`
          : learner.test_status === 'not_booked'
            ? 'Not booked yet'
            : learner.test_status === 'booked'
              ? 'Booked, date not given'
              : null,
      ),
    ],
    ['Lessons per week', answer(learner.lessons_per_week)],
    [
      'Usual days / times',
      answer([...learner.preferred_days, ...learner.preferred_times].join(', ') || null),
    ],
  ];

  return (
    <aside className={`panel${open ? ' open' : ''}`} role="dialog" aria-modal="true" aria-labelledby="panelTitle" aria-hidden={!open}>
      <header className="p-head">
        <div className="p-top">
          <div className="p-id">
            <span className="avatar big" aria-hidden="true">
              {initials(learner.name)}
              {reviewed && (
                <span className="tick">
                  <Icon name="check" />
                </span>
              )}
            </span>
            <div>
              <h2 id="panelTitle">{learner.name}</h2>
              <p>
                {isActive && item
                  ? `${ordinal(item.lesson.class_no)} class ${relDay(localDate(item.lesson.starts_at, tz), board.today)}`
                  : `Got in touch ${relDay(learner.contacted_date, board.today)}`}
                {' · '}
                {learner.phone}
              </p>
            </div>
          </div>
          <button className="close" aria-label="Close summary" onClick={onClose}>
            <Icon name="x" />
            <span>Close</span>
          </button>
        </div>
        <div className="p-pills">
          {isActive && item ? <span className="pill pill-stage">{ordinal(item.lesson.class_no)} class</span> : <StagePill learner={learner} />}
          {isActive && item?.lesson.status === 'completed' && (
            <span className="pill pill-done">
              <Icon name="check" />
              Finished
            </span>
          )}
          {isActive && item?.lesson.status === 'no_show' && <span className="pill pill-noshow">No-show</span>}
          <PriorityPill p={learner.priority} />
          {reviewed && (
            <span className="pill pill-ok">
              <Icon name="check" />
              Reviewed
            </span>
          )}
        </div>
      </header>

      <div className="p-body">
        {learner.attention_note && (
          <div className="why why-flag">
            <Icon name="flag" />
            <div>
              <b>Asked on WhatsApp</b>
              <span>{learner.attention_note}</span>
            </div>
          </div>
        )}
        {item?.lesson.status === 'reschedule_requested' && (
          <div className="why why-flag">
            <Icon name="move" />
            <div>
              <b>Wants to reschedule</b>
              <span>{firstName(learner.name)} tapped Reschedule on a reminder. Use Reschedule below to pick a new time.</span>
            </div>
          </div>
        )}
        {!isActive && (
          <div className={`why why-${learner.priority.toLowerCase()}`}>
            <Icon name={learner.priority === 'High' ? 'warn' : learner.priority === 'Medium' ? 'clock' : 'check'} />
            <div>
              <b>{learner.priority} priority</b>
              <span>
                {learner.days_to_test === null && learner.test_status === 'booked'
                  ? 'They have a test booked but not the date yet, so priority may be higher. Worth asking.'
                  : learner.days_to_test === null || learner.days_to_test < 0
                  ? 'No driving test booked yet.'
                  : `Driving test ${testWhen(learner.days_to_test)}. ${
                      learner.priority === 'High'
                        ? 'That is under 2 weeks away.'
                        : learner.priority === 'Medium'
                          ? 'That is under 4 weeks away.'
                          : 'That is 4 weeks or more away.'
                    }`}
              </span>
            </div>
          </div>
        )}

        <h3 className="sec">Summary</h3>
        <dl className="sum">
          {isActive && item && (
            <SumRow
              ic="clock"
              label="This class"
              value={`${ordinal(item.lesson.class_no)} class · ${lessonTypeLabel(String(item.lesson.lesson_type))}`}
              sub={`${longDate(localDate(item.lesson.starts_at, tz))}, ${timeStr(item.lesson.starts_at, tz)} to ${timeStr(item.lesson.ends_at, tz)} with ${item.lesson.instructor_name}`}
            />
          )}
          <SumRow
            ic="id"
            label="Driving licence"
            value={lic?.text ?? 'Not asked yet'}
            sub={lic?.sub ?? null}
            cls={lic?.cls ?? 'na'}
          />
          <SumRow
            ic="cal"
            label="Driving test"
            value={learner.test_date ? longDate(learner.test_date) : learner.test_status === 'booked' ? 'Booked' : 'Not booked yet'}
            sub={
              learner.test_date
                ? `Test ${testWhen(learner.days_to_test)}`
                : learner.test_status === 'booked'
                  ? 'They have a test booked but have not given the date'
                  : learner.test_status === 'not_booked'
                    ? 'They have not booked a test yet'
                    : 'Not asked yet'
            }
          />
          <SumRow
            ic="pin"
            label="Where they live"
            value={learner.postcode ?? 'Not asked yet'}
            sub={learner.postcode ? 'Postcode or area they gave' : null}
            cls={learner.postcode ? undefined : 'na'}
          />
          <SumRow
            ic="car"
            label="Car type"
            value={learner.transmission ? (learner.transmission === 'automatic' ? 'Automatic' : 'Manual') : 'Not asked yet'}
            sub={learner.transmission ? `Wants lessons in ${learner.transmission === 'automatic' ? 'an automatic' : 'a manual'} car` : null}
            cls={learner.transmission ? undefined : 'na'}
          />
        </dl>

        <h3 className="sec">
          <span>Preferred dates and times</span>
        </h3>
        {learner.preferred_slots.length ? (
          <ul className="items">
            {learner.preferred_slots.map((p, i) => (
              <li key={`${p.date}-${p.from}-${i}`}>
                <Icon name="cal" />
                <span>
                  {longDate(p.date)}
                  <small>
                    {p.to ? `Between ${p.from} and ${p.to}` : `At ${p.from}`}
                    {p.text ? ` · they said "${p.text}"` : ''}
                    {p.date < board.today ? ' · already passed' : ''}
                  </small>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="none">None given yet. The agent asks for at least 3 dates and times.</p>
        )}

        <h3 className="sec">Answers from the WhatsApp chat</h3>
        <dl className="answers">
          {answers.map(([q, a]) => (
            <div key={q}>
              <dt>{q}</dt>
              <dd className={a.na ? 'na' : undefined}>{a.text}</dd>
            </div>
          ))}
        </dl>

        {isActive && item && (
          <>
            <h3 className="sec">Reminders for this class</h3>
            <ReminderList reminders={item.reminders} tz={tz} />
          </>
        )}

        <h3 className="sec">
          <span>{isActive ? 'Upcoming lessons' : 'Lessons booked'}</span>
          {(learner.upcoming.length > 0 || learner.stage.completed > 0) && (
            <button className="btn btn-outline btn-sm" onClick={() => onAction('next', lastUpcoming ?? undefined)}>
              <Icon name="calplus" />
              Book next class
            </button>
          )}
        </h3>
        {learner.upcoming.length ? (
          <ul className="items">
            {learner.upcoming.map((l) => (
              <li
                key={l.id}
                className="clickable"
                role="button"
                tabIndex={0}
                onClick={() => onOpenLesson(l)}
                onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onOpenLesson(l))}
                aria-label={`Lesson on ${longDate(localDate(l.starts_at, tz))} at ${timeStr(l.starts_at, tz)}. Open to cancel, reschedule or remind.`}
              >
                <Icon name="cal" />
                <span>
                  {longDate(localDate(l.starts_at, tz))}
                  <small>
                    {timeStr(l.starts_at, tz)} to {timeStr(l.ends_at, tz)} · {lessonTypeLabel(String(l.lesson_type))} · {l.instructor_name}
                  </small>
                </span>
                <Icon name="chev" />
              </li>
            ))}
          </ul>
        ) : (
          <p className="none">None yet. Use AI booking or Manual booking below.</p>
        )}
        {!learner.window_open && <WindowWarning learner={learner} />}
      </div>

      <footer className="p-foot">
        <div className="acts">
          {isActive && item ? (
            <>
              <button className="btn btn-ghost" onClick={() => onAction('message')}>
                <Icon name="chat" />
                Message
              </button>
              {!lessonOver && (
                <>
                  <button className="btn btn-danger-outline" onClick={() => onAction('cancel', item.lesson)}>
                    <Icon name="ban" />
                    Cancel booking
                  </button>
                  <button className="btn btn-outline" onClick={() => onAction('reschedule', item.lesson)}>
                    <Icon name="move" />
                    Reschedule
                  </button>
                </>
              )}
              <button className={`btn ${lessonOver ? 'btn-primary' : 'btn-outline'}`} onClick={() => onAction('next', lastUpcoming ?? item.lesson)}>
                <Icon name="calplus" />
                Book next class
              </button>
              {!lessonOver && (
                <button className="btn btn-primary" onClick={() => onAction('reminders', item.lesson)}>
                  <Icon name="bell" />
                  Set reminders
                </button>
              )}
            </>
          ) : (
            <>
              <button className="btn btn-ghost" onClick={() => onAction('message')}>
                <Icon name="chat" />
                Send message
              </button>
              <button className="btn btn-outline" onClick={() => onAction('manual')}>
                <Icon name="pencil" />
                Manual booking
              </button>
              <button className="btn btn-primary" onClick={() => onAction('ai')}>
                <Icon name="spark" />
                AI booking
              </button>
            </>
          )}
        </div>
        {isActive && item && (
          <div className="review-row">
            <button
              className="btn btn-review btn-finish"
              aria-pressed={item.lesson.status === 'completed'}
              onClick={() => onAction('finished', item.lesson)}
              disabled={finishBusy || (item.lesson.status !== 'completed' && Date.parse(item.lesson.starts_at) > now)}
              title={item.lesson.status === 'completed' ? 'Click to mark as not finished' : 'Mark this class as finished'}
            >
              <Icon name="check" />
              {item.lesson.status === 'completed' ? 'Class finished' : 'Mark class finished'}
            </button>
            <small>
              {item.lesson.status === 'completed'
                ? `${ordinal(item.lesson.class_no)} class marked as finished. Click again to undo.`
                : Date.parse(item.lesson.starts_at) > now
                  ? `You can tick this off once the class starts (${timeStr(item.lesson.starts_at, tz)}).`
                  : item.lesson.status === 'no_show'
                    ? 'Marked as a no-show. Tick it if the class did happen.'
                    : 'Tick when the class is done, so you can see at a glance what has happened.'}
            </small>
          </div>
        )}
        {!isActive && (
          <div className="review-row">
            <button
              className="btn btn-review"
              aria-pressed={reviewed}
              onClick={() => onAction('review')}
              disabled={reviewBusy}
              title={reviewed ? 'Click to mark as not reviewed' : 'Mark this learner as reviewed'}
            >
              <Icon name="check" />
              {reviewed ? 'Reviewed' : 'Review completed'}
            </button>
            <small>
              {reviewed
                ? 'Marked as reviewed. Click again to undo.'
                : 'Tick when you have dealt with this learner, so you don’t check them again.'}
            </small>
          </div>
        )}
      </footer>
      {/* nextUpcoming kept for screen readers' context */}
      <span className="sr-only">{nextUpcoming ? `Next lesson ${shortDate(localDate(nextUpcoming.starts_at, tz))}` : 'No lessons booked'}</span>
    </aside>
  );
}
