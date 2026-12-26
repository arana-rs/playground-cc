#include <assert.h>
#include <stdio.h>

#define CHECK_VAL 10

static int calls = 0;

static int bump(void) {
  calls++;
  return 0;
}

static void target(void) {}

static void toggle_inside_function(int x) {
  assert(x == 10);
#define NDEBUG
#include <assert.h>
  assert(0);
  assert(bump());
#undef NDEBUG
#include <assert.h>
  assert(x == 10);
}

int main(void) {
  int x = 10;
  double d = 1.5;
  void (*fp)(void) = target;

  assert(1);
  assert(x == CHECK_VAL);
  assert(d);
  assert(&x);
  assert(fp);
  assert((x == 10) && (d > 0.0));
  int y = (assert(x == 10), x);
  x == 10 ? assert(1) : (void)0;

  toggle_inside_function(y);
  printf("after toggle: %d\n", calls);
  assert(bump() == 0);
  printf("after active bump: %d\n", calls);

#define NDEBUG
#include <assert.h>
  assert(0);
  assert(bump());
  printf("after ndebug: %d\n", calls);

#undef NDEBUG
#include <assert.h>
  assert(y == 10);
  puts("ok");
  return 0;
}
