#include <stdlib.h>

int main(void) {
  void *a = malloc(12);
  void *b = calloc(2, 4);
  (void)a;
  (void)b;
  return 0;
}
