#include <stdio.h>

_Static_assert(sizeof(_Bool) == 1 && _Alignof(_Bool) == 1, "_Bool");
_Static_assert(sizeof(char) == 1 && sizeof(signed char) == 1 && sizeof(unsigned char) == 1, "char");
_Static_assert(sizeof(short) == 2 && sizeof(unsigned short) == 2, "short");
_Static_assert(sizeof(int) == 4 && sizeof(unsigned int) == 4, "int");
_Static_assert(sizeof(long) == 8 && sizeof(unsigned long) == 8, "long");
_Static_assert(sizeof(long long) == 8 && sizeof(unsigned long long) == 8, "llong");
_Static_assert(sizeof(float) == 4 && _Alignof(float) == 4, "float");
_Static_assert(sizeof(double) == 8 && _Alignof(double) == 8, "double");

int main(void) {
  char c = (char)-1;
  signed char sc = 127;
  sc++;
  unsigned char uc = 255;
  uc++;
  printf("%d %d %u\n", c < 0, (int)sc, (unsigned int)uc);

  /* Integer promotions and LP64 usual arithmetic conversions. */
  unsigned short us = 60000;
  short ss = -1;
  printf("%zu %d\n", sizeof(us + ss), (int)(us + ss));

  int si = -1;
  unsigned int ui = 1U;
  long sl = -1L;
  unsigned long ul = 1UL;
  long long sll = -1LL;

  /* int + unsigned int -> unsigned int; long + unsigned int -> long; long long + unsigned long -> ullong */
  printf("%zu %d\n", sizeof(si + ui), (si + ui) > 0U);
  printf("%zu %d\n", sizeof(sl + ui), (sl + ui) == 0L);
  printf("%zu %d\n", sizeof(sll + ul), (sll + ul) == 0ULL);
  printf("%d %d %d\n", (int)((unsigned int)-1 < ui), (int)(sl < (long)ui), (int)((unsigned long long)sll > ul));

  /* Signed wrapping conversions and _Bool normalization. */
  printf("%d %d %u\n", (int)(signed char)200, (int)0x80000000U, (unsigned int)(unsigned short)-1);
  _Bool b = 2;
  _Bool bz = (_Bool)-0.0;
  printf("%d %d %d\n", (int)b, (int)bz, (int)(_Bool)0.5);

  switch (0xffffffffU) {
    case -1:
      printf("matched\n");
      break;
    default:
      printf("missed\n");
      break;
  }

  int side = 10;
  printf("%zu %d\n", sizeof(side + 1L), side);
  return 0;
}
