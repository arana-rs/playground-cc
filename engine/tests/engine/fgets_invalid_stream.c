#include <stdio.h>

int main(void) {
  char b[4];
  int x = 0;
  fgets(b, 4, (FILE *)&x);
  return 0;
}
