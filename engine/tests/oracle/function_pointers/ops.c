#include "ops.h"

static int scale_three(int x) {
  return x * 3;
}

int add(int a, int b) {
  return a + b;
}

int sub(int a, int b) {
  return a - b;
}

int mul(int a, int b) {
  return a * b;
}

BinOp choose_op(int code) {
  if (code == 0) return add;
  if (code == 1) return sub;
  return mul;
}

int (*pick_binary(int code))(int, int) {
  if (code == 0) return &add;
  if (code == 1) return sub;
  return &mul;
}

int apply_unary(UnaryFn f, int x) {
  return f(x);
}

int apply_direct_param(int f(int), int x) {
  return (*f)(x);
}

int (*get_static_scaler(void))(int) {
  return &scale_three;
}
