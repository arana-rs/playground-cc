#include <stdlib.h>

int main(void) {
  for (int i = 0; i < 4; i++) {
    void *p = malloc(10);
    (void)p;
  }
  return 0;
}
