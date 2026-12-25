#ifndef BASE_H
#define BASE_H

#include <stdint.h>

typedef struct Pair {
  int32_t a;
  int32_t b;
} Pair;

#define PAIR_SUM(p) ((p).a + (p).b)

#endif
