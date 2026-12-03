// Reports — the instructor's Learner Desk: diary, prospective learners and
// active learners, with booking, rescheduling, reminders and WhatsApp messages.
import type { Metadata } from 'next';
import { Atkinson_Hyperlegible, Lexend } from 'next/font/google';
import { ReportsDesk } from '@/components/reports/reports-desk';

// The approved design uses these two very legible fonts.
const body = Atkinson_Hyperlegible({ subsets: ['latin'], weight: ['400', '700'], variable: '--ld-font-body', display: 'swap' });
const head = Lexend({ subsets: ['latin'], weight: ['500', '600', '700'], variable: '--ld-font-head', display: 'swap' });

export const metadata: Metadata = { title: 'Reports' };

export default function ReportsPage() {
  return <ReportsDesk fontClassName={`${body.variable} ${head.variable}`} />;
}
