import { Suspense } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Button } from '@ermulaku/ui';
import { isLocale, type Locale } from '@/i18n/config';
import { getDictionary, type Dictionary } from '@/i18n/dictionaries';
import { getMyBookings, type MyBooking } from '@/lib/queries';
import { requireSessionToken } from '@/lib/session';
import { LessonsView } from '@/components/LessonsView';
import { LessonsSkeleton } from '@/components/LessonsSkeleton';

export default async function LessonsPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<React.JSX.Element> {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();

  const dict = getDictionary(locale);
  const t = dict.lessons;

  // Outside the try: `redirect` signals by throwing, so a catch-all would swallow it.
  const token = await requireSessionToken(locale);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1 className="page__title">{t.title}</h1>
          <p className="page__subtitle">{t.subtitle}</p>
        </div>
        <Link href={`/${locale}/tutors`}>
          <Button variant="secondary">{t.browse}</Button>
        </Link>
      </header>

      <Suspense fallback={<LessonsSkeleton label={t.loading} />}>
        <LessonsList token={token} locale={locale} dict={dict} />
      </Suspense>
    </div>
  );
}

/** Fetches the bookings; streamed in behind the skeleton so the header shows at once. */
async function LessonsList({
  token,
  locale,
  dict,
}: {
  token: string;
  locale: Locale;
  dict: Dictionary;
}): Promise<React.JSX.Element> {
  let bookings: MyBooking[];
  try {
    bookings = await getMyBookings(token);
  } catch {
    bookings = [];
  }
  return <LessonsView bookings={bookings} locale={locale} dict={dict} />;
}
