#include <stdio.h>
#include <string.h>
#include "ops.h"

static BinOp static_table[3] = { add, &sub, NULL };

static int inc(int x) {
  return x + 1;
}

static int negate(int x) {
  return -x;
}

static int call_via_void_cast(int (*orig)(int), int x) {
  void (*erased)(void) = (void (*)(void))orig;
  int (*restored)(int) = (int (*)(int))erased;
  return restored(x);
}

int main(void) {
  BinOp fp = add;
  BinOp ops[3] = { add, sub, mul };
  struct Calc calc = { .op = mul, .bias = 1 };
  union FnOrInt u;
  u.fn = inc;

  size_t (*len_fn)(const char *) = strlen;
  int (*cmp_fn)(const char *, const char *) = &strcmp;

  printf("%d %d %d\n", static_table[0](4, 5), static_table[1](9, 3), static_table[2] == NULL);
  for (int i = 0; i < 3; i++) {
    printf("%d%s", ops[i](6, 2), i < 2 ? " " : "\n");
  }
  printf("%d %d\n", choose_op(2)(3, 4), pick_binary(1)(10, 4));
  printf("%d %d\n", calc.op(4, 5) + calc.bias, u.fn(41));
  printf("%d %d %d\n", apply_unary(inc, 5), apply_direct_param(negate, 7), get_static_scaler()(6));
  printf("%d %d %d\n", (*add)(2, 3), (**add)(4, 5), (&*inc)(10));
  printf("%d %d %d %d %d\n", fp == add, fp != sub, fp != 0, fp != NULL, (1 ? add : NULL)(7, 8));
  printf("%d %zu %zu\n", call_via_void_cast(inc, 9), sizeof(BinOp), sizeof(fp));
  printf("%zu %d\n", len_fn("hello"), cmp_fn("abc", "abd") < 0);
  return 0;
}
