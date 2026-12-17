#include <stdio.h>
#include <string.h>

static void copy_n(char *dst, const char *src, size_t n) {
  char *res = strncpy(dst, src, n);
  (void)res;
}

static int sign_of(int x) {
  return (x > 0) - (x < 0);
}

int main(int argc, char *argv[]) {
  (void)argv;
  char buf[32];
  char dst[32];

  strcpy(buf, "hello");
  strcat(buf, ", ");
  strncat(buf, "world!!", (size_t)(4 + argc));
  printf("%zu:%s\n", strlen(buf), buf);

  memset(dst, 'x', 8);
  copy_n(dst, "hi", 5);
  printf("%s|%d|%d|%d\n", dst, (int)dst[3], (int)dst[4], (int)dst[5]);
  copy_n(dst, "abcdef", (size_t)(2 + argc));
  printf("%.3s\n", dst);

  printf("%d %d %d\n", sign_of(strcmp("abc", "abd")), sign_of(strcmp("abc", "abc")),
         sign_of(strncmp("abx", "aby", 2)));
  printf("%d %d\n", sign_of(memcmp("a\0b", "a\0c", 3)), sign_of(memcmp("a\0b", "a\0b", 2)));

  const char *hay = "abracadabra";
  char *c1 = strchr(hay, 'a');
  char *c2 = strrchr(hay, 'a');
  char *c3 = strchr(hay, 'z');
  char *c4 = strrchr(hay, '\0');
  char *sub1 = strstr(hay, "cad");
  char *sub2 = strstr(hay, "");
  char *sub3 = strstr(hay, "xyz");
  printf("%td %td %d %td\n", c1 - hay, c2 - hay, c3 == NULL, c4 - hay);
  printf("%td %d %d\n", sub1 - hay, sub2 == hay, sub3 == NULL);

  char mv[12] = "abcdef";
  memmove(mv + 2, mv, 4);
  mv[6] = '\0';
  printf("%s\n", mv);
  memmove(mv, mv + 2, 4);
  mv[4] = '\0';
  printf("%s\n", mv);

  int vals[2] = {123, 456};
  int out[2] = {0, 0};
  int *p = &vals[1];
  int *q = NULL;
  memcpy(out, vals, sizeof(vals));
  memcpy(&q, &p, sizeof(p));
  memcpy(out, out, 0);
  printf("%d %d %d\n", out[0], out[1], *q);

  const unsigned char *s = (const unsigned char *)"ok";
  printf("%s [%5s][%-5s][%4.0s]\n", (const char *)s, "hi", "hi", "xyz");
  puts(mv);
  return 0;
}
