1. Add a nightly handler that delivers a statement to every subscribed workspace for the supplied day. Quiet days should show zero usage.
2. Keep the existing limit of one delivery per workspace per day across automatic and manual sends.
3. On a timeout, retry once. If that times out too, fail the run so it can be rescheduled.
