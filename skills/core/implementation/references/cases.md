# Rework Cases

Generalized from real review rounds where every test was green because the tests used invented data. Read only the sections that match your change. Each line is `what went wrong -> how to check`.

| Change | Section | Most often missed |
|---|---|---|
| Aggregation, reconciliation, statistics, reading another module's data | A | A failed, truncated, or corrupt read counted as zero or as balanced |
| Payment, refund, renewal, quota | B | Events out of order or repeated; the same money counted twice |
| Timing, counting, saving progress, submitting | C | Handled on one path only |
| Interactive UI, recording, playback, account switching | D | A late response written into a new account or session |
| Cleanup, account deletion, scheduled jobs, scripts | E | Two jobs overlapping; one bad record stopping the run |

## A. Aggregation & Reconciliation

- A summary read a collection that no code writes, so it was always zero -> find the writer before designing the read.
- A composite ID was parsed as a plain group ID, so totals stayed at zero -> create test data through the real writer.
- Missing credentials, a failed read, or a truncated page still displayed as balanced -> test missing, error, truncated, and single-corrupt-record input for each source; none may yield zero or balanced.
- A banner said the data was incomplete while the numbers below looked normal -> mark each affected number as failed or unverifiable.
- Test transactions mixed into production totals -> trace where the test marker comes from for each record type; list unmarked records separately.
- Two sources each recorded the same event and doubled the count -> name one authoritative source and treat the other as a signal.
- Past entitlement was derived from the current state -> decide by the start and end times that applied then.

## B. Payments, Refunds & Quota

- A refund arrived before its payment and was only logged -> shuffle arrival order; every event leaves a retryable record.
- A hand-written fixture held a field the provider never sends, hiding a broken refund -> build fixtures from the real payload of the API version in use.
- A repeated notification granted a refunded renewal again -> replay all older notifications after the refund.
- A usage flag had no caller, so the rule that depended on it never applied -> walk the real user flow end to end.
- Local state said cancelled while the provider kept charging -> assert local and external state separately; make failures retryable and visible.
- A second refund job overwrote the first -> test two in a row.
- Candidates left unscheduled were reported as quota exhausted -> read quota only from the live balance and recheck right after an upgrade.

## C. Timing, Counting & Saving

- An idle threshold covered resume and heartbeat but not save, pause, or exit -> list every settlement entrypoint and share one function.
- Check and write were split across transactions, so an interruption left them inconsistent -> keep both in one transaction.
- Code checked `ok` but ignored `saved: false` -> assert the visible result for every response shape.
- A failed submission was marked complete and could not be retried -> track saving and submitting separately.
- Work finished yesterday counted toward today -> decide by completion time, not issue time, and test across midnight.
- The answer on screen differed from the answer that was graded -> test rapid input, submit before save returns, clear, and refresh.
- An exhausted quota was shown as a network error -> map each error code to its own message and exit; offer retry only when it can work.

## D. Interactive UI & Account Switching

- A response for account A arrived after switching to B and was written into B -> capture account and session at the start, compare after every `await`, and drop mismatches.
- A component expected a field that the server deliberately withholds -> run it on real server responses for every registered item.
- A duration was invented when no recording existed -> with missing data, report nothing and do not mark complete.
- Automatic stop used a different callback and lost the recording -> test manual stop, automatic stop, redo, and delete.
- A deleted recording was still uploaded -> assert zero requests after deletion.
- A failed playback still used up an attempt -> count only successful playback and reuse the same ID on retry.
- Hidden content leaked through an accessibility label -> check labels and API responses, not only visible text.
- Leaving midway and returning left no way out -> re-enter from every intermediate state.

## E. Cleanup, Deletion & Scripts

- Cleanup raced with restore, or with a second cleanup, and deleted new data -> claim the state first, recheck just before deleting, and test interleaving.
- Replaying an old request triggered deletion again -> give each request a timestamp or generation and reject stale ones.
- The deletion list missed a collection or removed data still in use -> derive it from the real writers, not from memory.
- Deleting usage records reset the quota -> compare the remaining quota before and after cleanup.
- One corrupt record stopped the whole run -> skip it, count it, and continue.
- The restore entrypoint was unreachable in the real application -> start from the application root without injecting parameters.
- Only the new endpoint was disabled, so offline clients could still write -> list every write entrypoint.
- A script could reach production or accept a future date for a real deletion -> verify the target environment and refuse test-only options in real runs.
