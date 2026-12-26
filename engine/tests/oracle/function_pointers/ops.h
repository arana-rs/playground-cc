#ifndef OPS_H
#define OPS_H

typedef int (*BinOp)(int, int);
typedef int UnaryFn(int);

struct Calc {
  BinOp op;
  int bias;
};

union FnOrInt {
  int (*fn)(int);
  int tag;
};

int add(int a, int b);
int sub(int a, int b);
int mul(int a, int b);
BinOp choose_op(int code);
int (*pick_binary(int code))(int, int);
int apply_unary(UnaryFn f, int x);
int apply_direct_param(int f(int), int x);
int (*get_static_scaler(void))(int);

#endif
