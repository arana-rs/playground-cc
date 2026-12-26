#include "counter.h"

int shared_total = 10;
int shared_arr[3] = { 3, 6, 9 };
const int shared_limit = 100;

static int local_state = 100;

static int helper(int x) {
  return x + 10;
}

extern int extra_from_main;
int *extra_ptr = &extra_from_main;

void add_total(int delta) {
  shared_total += delta;
  if (shared_total > shared_limit) {
    shared_total = shared_limit;
  }
}

Pair make_pair(int a, int b) {
  Pair p = { .first = a, .second = b };
  return p;
}

int combine(Pair p, enum Mode mode) {
  return p.first + (mode == MODE_ADD ? p.second : -p.second);
}

int counter_local_step(void) {
  local_state = helper(local_state);
  return local_state;
}

int sum_nodes(const Node *head) {
  int total = 0;
  for (const Node *cur = head; cur != 0; cur = cur->next) {
    total += cur->value;
  }
  return total;
}

int read_via_extern_ptr(void) {
  return *extra_ptr;
}
