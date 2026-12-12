import { Card, Skeleton } from '@ermulaku/ui';

/**
 * Placeholder tabs and lesson cards shown while the bookings load. Each bar sits in the same
 * class as the text it stands in for, so the page doesn't jump when `LessonsView` replaces it.
 */
export function LessonsSkeleton({ label }: { label: string }): React.JSX.Element {
  return (
    <div role="status" aria-busy="true">
      <span className="visually-hidden">{label}</span>
      <div className="tabs">
        <span className="tab skeleton-line">
          <Skeleton width="4.5rem" height="0.75em" />
        </span>
        <span className="tab skeleton-line">
          <Skeleton width="3.5rem" height="0.75em" />
        </span>
      </div>
      <ul className="lesson-list">
        {[0, 1, 2].map((i) => (
          <li key={i}>
            <Card className="lesson-card">
              <Skeleton width="3rem" height="3rem" rounded />
              <div className="lesson-card__main">
                <span className="lesson-card__subject skeleton-line">
                  <Skeleton width="40%" height="0.75em" />
                </span>
                <span className="lesson-card__sub skeleton-line">
                  <Skeleton width="30%" height="0.75em" />
                </span>
                <span className="lesson-card__when skeleton-line">
                  <Skeleton width="55%" height="0.75em" />
                </span>
              </div>
              <div className="lesson-card__side">
                <span className="th-pill skeleton-line">
                  <Skeleton width="4rem" height="0.75em" />
                </span>
                <span className="link-btn skeleton-line">
                  <Skeleton width="8rem" height="0.75em" />
                </span>
              </div>
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}
