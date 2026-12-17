#include <stdio.h>

int main(void) {
  int c;
  int count = 0;
  while ((c = getchar()) != EOF) {
    printf("%02x ", c);
    count++;
  }
  int e1 = getchar();
  int e2 = getchar();
  printf("count=%d eof=%d/%d\n", count, e1 == EOF, e2 == EOF);
  return 0;
}
