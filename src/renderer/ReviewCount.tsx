export function ReviewCount({ count }: { count: number }) {
  return <span className="review-inbox-count" aria-hidden="true">{count > 99 ? '99+' : count}</span>;
}
