/**
 * Instant skeleton while the work-order route's server component resolves, so
 * a card click paints immediately. The detail page itself then renders from
 * the board's cached data (useWorkOrder initialData) without a spinner.
 */
export default function WorkOrderLoading() {
  const bar = "rounded bg-gray-200/70 dark:bg-white/[0.06] animate-pulse";
  return (
    <div className="flex h-full flex-col overflow-hidden" style={{ background: "var(--main-bg)" }}>
      <div className="flex items-center gap-3 border-b border-gray-100 px-6 py-4 dark:border-white/[0.06]">
        <div className={`${bar} h-4 w-24`} />
        <div className={`${bar} h-4 w-40`} />
      </div>
      <div className="flex-1 space-y-6 overflow-hidden px-6 py-6">
        <div className={`${bar} h-7 w-72`} />
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="space-y-2">
              <div className={`${bar} h-3 w-16`} />
              <div className={`${bar} h-4 w-28`} />
            </div>
          ))}
        </div>
        <div className={`${bar} h-40 w-full rounded-xl`} />
      </div>
    </div>
  );
}
