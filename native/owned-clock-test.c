/* Portable arithmetic unit. No helper/guard, process lifecycle, clocks, files,
 * provider, browser or host probes are executed. */
#include "owned-clock.h"
#include <assert.h>
#include <stdio.h>
int main(void){
  uint64_t cap=own_shorten_cap(50000,100000,99000,1000);
  assert(cap==2000);
  assert(own_shorten_cap(cap,100000,90000,1100)==2000);
  uint64_t deadline=own_clip_stop(0,10000,50000,100000,95000,1000);
  assert(deadline==6000); /* current wall remainder is stricter than budget */
  deadline=own_clip_stop(deadline,10000,50000,100000,94000,2000);
  assert(deadline==6000); /* backward wall jump cannot extend */
  deadline=own_clip_stop(deadline,10000,50000,100000,99000,2000);
  assert(deadline==3000); /* forward wall jump during stop shortens */
  assert(own_escalate(deadline,50000,100000,99000,2000,10000));
  deadline=own_clip_stop(deadline,10000,50000,100000,100001,2100);
  assert(deadline==2100); /* already past wall limit: no fresh stop budget */
  int late=own_sticky_miss(0,deadline,50000,100000,100001,2100);
  assert(late);
  deadline=own_clip_stop(deadline,10000,50000,100000,90000,2200);
  assert(deadline==2100);
  assert(own_sticky_miss(late,deadline,50000,100000,90000,2200));
  assert(own_limit_reached(deadline,50000,100000,90000,2200));
  assert(own_escalate(deadline,50000,100000,90000,2200,10000));
  assert(own_clip_stop(0,5000,20000,10000,10001,1000)==1000);
  assert(own_clip_stop(0,5000,20000,10000,10000,1000)==1000);
  assert(!own_limit_missed(1000,20000,10000,10000,1000));
  assert(own_limit_reached(1000,20000,10000,10000,1000));
  assert(own_clip_stop(0,5000,2000,0,0,1000)==2000);
  assert(own_limit_missed(2000,2000,0,0,2001));
  assert(own_add_saturating(UINT64_MAX-3,10)==UINT64_MAX);
  assert(own_wall_due(UINT64_MAX,0,UINT64_MAX-1)==UINT64_MAX);
  assert(own_wall_due(1,2,100)==100);
  puts("{\"kind\":\"owned-clockmath-unit\",\"result\":\"PASS\",\"producerExecuted\":false}");
  return 0;
}
