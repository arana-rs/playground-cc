#include <stddef.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char *argv[]) {
  printf("argc=%d\n", argc);
  printf("argv1_null=%d\n", argv[argc] == NULL);
  printf("name=%s\n", argv[0]);
  printf("len=%zu\n", strlen(argv[0]));
  argv[0][0] = 'M';
  printf("edited=%s\n", argv[0]);
  return argc;
}
