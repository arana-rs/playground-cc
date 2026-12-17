#include <stdio.h>

int main(void) {
  unsigned int a = 0x12345678U;
  unsigned int b = 0xabcdef01U;
  printf("%08x %08x %08x %08x\n", ~a, a & b, a | b, a ^ b);

  int neg = -17;
  printf("%d %d %d\n", neg >> 1, neg >> 4, (-1) >> 10);

  unsigned long ul = 1UL << 63;
  printf("%lu %lu\n", ul >> 63, (ul >> 1) << 1);

  unsigned char uc = 0x0fU;
  uc <<= 6;
  printf("%u\n", (unsigned int)uc);

  unsigned int c = 0xff00U;
  c &= 0x0ff0U;
  c |= 0x0005U;
  c ^= 0x00ffU;
  c <<= 2;
  c >>= 1;
  printf("%u\n", c);

  long sl = -1024L;
  sl >>= 5;
  printf("%ld\n", sl);
  return 0;
}
