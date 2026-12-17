#include <stdio.h>
#include <string.h>

int main(int argc, char *argv[]) {
  (void)argv;
  FILE *f = stdin;
  char keep[6] = "keep!";
  char *r0 = fgets(keep, 0, f);
  char *rneg = fgets(keep, argc - 6, f);
  printf("n0=%d neg=%d keep=%s\n", r0 == NULL, rneg == NULL, keep);

  char one[4] = "XYZ";
  char *r1 = fgets(one, 1, f);
  printf("n1=%d b0=%d b1=%c\n", r1 == one, one[0], one[1]);

  char buf[6];
  int idx = 0;
  while (fgets(buf, (int)sizeof(buf), f) != NULL) {
    printf("line%d(len=%zu):[%s]\n", idx, strlen(buf), buf);
    idx++;
  }

  char untouched[8] = "still";
  char *at_eof = fgets(untouched, (int)sizeof(untouched), stdin);
  char *one_at_eof = fgets(one, 1, stdin);
  printf("eof=%d untouched=%s one_eof=%d\n", at_eof == NULL, untouched, one_at_eof == one);
  return 0;
}
