#include <stddef.h>
#include <stdio.h>

enum Sign { NEG = -2, ZERO = 0, POS = 3 };
enum Flags { READ = 1, WRITE = 2, EXEC = 4 };

typedef int i32;
typedef int *int_ptr;
typedef int pair[2];
typedef struct Box Box;

struct Box {
  enum Flags flags;
  pair dims;
  Box *inner;
};

int main(void) {
  enum Sign s = NEG;
  enum Flags f = READ | EXEC;
  printf("sign=%d pos=%d sizeof=%zu cmp=%d\n", (int)s, POS, sizeof(enum Sign), s < ZERO);
  printf("flags=%u sizeof=%zu uwrap=%d\n", (unsigned)f, sizeof(f), (READ - 2) > 0);

  i32 x = 15;
  int_ptr px = &x;
  pair p = {3, 4};
  Box inner = {WRITE, {7, 8}, NULL};
  Box outer = {READ | WRITE, {p[0], *px}, &inner};
  printf("outer=%u %d %d inner=%u %d\n",
         (unsigned)outer.flags,
         outer.dims[0],
         outer.dims[1],
         (unsigned)outer.inner->flags,
         outer.inner->dims[1]);

  {
    int Box = 42;
    typedef double i32;
    i32 half = 2.5;
    printf("shadow=%d %.1f\n", Box, half);
  }
  return 0;
}
