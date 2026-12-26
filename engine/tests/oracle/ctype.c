#include <ctype.h>
#include <stdio.h>

int main(void) {
  int (*pred)(int) = isalpha;
  int (*conv)(int) = toupper;

  printf("fp %d %d %d %d\n", !!pred('A'), !!pred('1'), conv('z'), conv(EOF));

  for (int c = -1; c <= 255; c++) {
    printf(
      "%d:%d%d%d%d%d%d%d%d%d%d%d:%d:%d\n",
      c,
      !!isalpha(c),
      !!isdigit(c),
      !!isalnum(c),
      !!isspace(c),
      !!isupper(c),
      !!islower(c),
      !!ispunct(c),
      !!isxdigit(c),
      !!iscntrl(c),
      !!isprint(c),
      !!isgraph(c),
      toupper(c),
      tolower(c)
    );
  }
  return 0;
}
