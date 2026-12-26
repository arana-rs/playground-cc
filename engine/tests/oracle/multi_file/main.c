#include <stdio.h>
#include "counter.h"

int extra_from_main = 77;
extern int unused_extern;

static int local_state = 1;

static int helper(int x) {
  return x * 3;
}

int main(void) {
  add_total(DOUBLE_VAL(4));
  printf("total=%d arr=%d limit=%d\n", shared_total, shared_arr[0] + shared_arr[2], shared_limit);

  {
    int shared_total = 5;
    printf("shadow=%d\n", shared_total);
    {
      extern int shared_total;
      shared_total += 2;
    }
    printf("shadow_after=%d\n", shared_total);
  }
  printf("total_after=%d\n", shared_total);

  Pair p = make_pair(7, 4);
  printf("add=%d sub=%d\n", combine(p, MODE_ADD), combine(p, MODE_SUB));

  Node n2 = { .value = 25, .next = 0 };
  Node n1 = { .value = 17, .next = &n2 };
  printf("nodes=%d\n", sum_nodes(&n1));

  local_state = helper(local_state);
  printf("main_static=%d counter_static=%d\n", local_state, counter_local_step());
  printf("ext_ptr=%d\n", read_via_extern_ptr());
  return 0;
}
