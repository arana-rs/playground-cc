#ifndef COUNTER_H
#define COUNTER_H

#define DOUBLE_VAL(x) ((x) * 2)

typedef struct Pair {
  int first;
  int second;
} Pair;

typedef struct Node {
  int value;
  struct Node *next;
} Node;

enum Mode {
  MODE_ADD = 1,
  MODE_SUB = -1
};

extern int shared_total;
extern int shared_arr[];
extern const int shared_limit;

void add_total(int delta);
Pair make_pair(int a, int b);
int combine(Pair p, enum Mode mode);
int counter_local_step(void);
int sum_nodes(const Node *head);
int read_via_extern_ptr(void);

#endif
