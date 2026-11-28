// Dispatch life cycle.
//
//   invited -> accepted  (answer sent to the grid; commitment becomes binding)
//           -> declined  (nothing could be committed)
//   accepted -> partially_withdrawn (some intervals retracted, others stand)
//            -> withdrawn           (every standing interval retracted)
//            -> settled             (all standing intervals have meter evidence)
//   partially_withdrawn -> withdrawn | settled
//   withdrawn -> settled
//
// A withdrawal frees capacity only once the grid acknowledges it.  While it is
// pending, the old answer remains the external commitment, and the part that
// can no longer be delivered is reported as unachievable rather than reused.

export const DispatchStates = Object.freeze({
  INVITED: 'invited',
  ACCEPTED: 'accepted',
  DECLINED: 'declined',
  PARTIALLY_WITHDRAWN: 'partially_withdrawn',
  WITHDRAWN: 'withdrawn',
  SETTLED: 'settled',
});
