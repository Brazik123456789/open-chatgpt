#ifndef OWN_CLOCK_H
#define OWN_CLOCK_H
#include <stdint.h>
#include <limits.h>
/* Pure arithmetic: the production helper and portable unit use these exact
 * functions. Wall jumps can shorten a common monotonic deadline, never extend. */
static inline uint64_t own_add_saturating(uint64_t a,uint64_t b){return UINT64_MAX-a<b?UINT64_MAX:a+b;}
static inline uint64_t own_min(uint64_t a,uint64_t b){return a<b?a:b;}
static inline uint64_t own_wall_due(uint64_t wall_limit,uint64_t wall_now,uint64_t mono_now){return own_add_saturating(mono_now,wall_limit>wall_now?wall_limit-wall_now:0);}
static inline uint64_t own_shorten_cap(uint64_t previous,uint64_t wall_limit,uint64_t wall_now,uint64_t mono_now){uint64_t due=own_wall_due(wall_limit,wall_now,mono_now);return previous?own_min(previous,due):due;}
static inline uint64_t own_clip_stop(uint64_t previous,uint64_t budget,uint64_t mono_cap,uint64_t wall_limit,uint64_t wall_now,uint64_t mono_now){uint64_t value=own_add_saturating(mono_now,budget);if(previous)value=own_min(value,previous);if(mono_cap)value=own_min(value,mono_cap);if(wall_limit)value=own_min(value,own_wall_due(wall_limit,wall_now,mono_now));return value;}
static inline int own_limit_reached(uint64_t stop,uint64_t mono_cap,uint64_t wall_limit,uint64_t wall_now,uint64_t mono_now){return (stop&&mono_now>=stop)||(mono_cap&&mono_now>=mono_cap)||(wall_limit&&wall_now>=wall_limit);}
static inline int own_limit_missed(uint64_t stop,uint64_t mono_cap,uint64_t wall_limit,uint64_t wall_now,uint64_t mono_now){return (stop&&mono_now>stop)||(mono_cap&&mono_now>mono_cap)||(wall_limit&&wall_now>wall_limit);}
static inline int own_within_budget(uint64_t limit,uint64_t now,uint64_t budget){return limit&&(now>=limit||limit-now<=budget);}
static inline int own_escalate(uint64_t stop,uint64_t mono_cap,uint64_t wall_limit,uint64_t wall_now,uint64_t mono_now,uint64_t budget){return own_within_budget(stop,mono_now,budget/2)||own_within_budget(mono_cap,mono_now,budget/2)||own_within_budget(wall_limit,wall_now,budget/2);}
static inline int own_sticky_miss(int previous,uint64_t stop,uint64_t mono_cap,uint64_t wall_limit,uint64_t wall_now,uint64_t mono_now){return previous||own_limit_missed(stop,mono_cap,wall_limit,wall_now,mono_now);}
#endif
