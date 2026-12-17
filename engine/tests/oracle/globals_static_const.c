#include <stdio.h>

#define EMPTY
#define ONE 1
#define TWO (ONE + ONE)
#define PASTE a ## b

int tentative;
int tentative = 7;
int tentative;
int zero_global;
double const_global = 1.5 + 2.5;
const int MAX_COUNT = 3;

static int secret_state = 10;
static int step_secret(int n);

int step_secret(int n) {
  secret_state += n;
  return secret_state;
}

int counter(void) {
  static int calls = 0;
  calls++;
  return calls;
}

int recurse_static(int n) {
  static int hits = 0;
  hits++;
  if (n > 0) recurse_static(n - 1);
  return hits;
}

int sum_const(const int x) {
  const int doubled = x * 2;
  return doubled + 1;
}

int main(void) {
  int self_val = 100;
#define self_val (self_val + 1)
  int PASTE = 42;
  EMPTY printf("%d %d %d %d %d\n", tentative, zero_global, (int)const_global, self_val, PASTE);
  printf("%d ", step_secret(5));
  printf("%d ", counter());
  printf("%d\n", counter());
  printf("%d %d %d\n", recurse_static(3), sum_const(MAX_COUNT), TWO);
  for (int i = 0; i < 3; i++) {
    static int loop_hits = 10;
    loop_hits += i;
    printf("%d ", loop_hits);
  }
  printf("\n");
  return 0;
}
