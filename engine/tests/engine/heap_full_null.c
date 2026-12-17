#include <stdio.h>
#include <stdlib.h>

int main(void) {
  void *a = malloc(32);
  void *b = malloc(32);
  printf("a=%d b=%d ", a != NULL, b == NULL);
  free(a);
  void *c = malloc(32);
  printf("c=%d\n", c != NULL);
  free(c);
  return 0;
}
