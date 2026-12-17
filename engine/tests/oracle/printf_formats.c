#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

int main(void) {
  /* Integer conversions, flags, width, precision, lengths, *. */
  printf("50%%|%d|%i|%u|%o|%x|%X|%c|\n", -42, 42, 42u, 64u, 0xdeadbeefu, 0xCAFEu, 65);
  printf("|%#x|%#X|%#x|%#o|%#o|%#.0o|%#.3o|%#05o|\n", 0xabU, 0xabU, 0U, 5U, 0U, 0U, 5U, 5U);
  printf("|%.0d|%.0u|%5.0d|%-6d|%+06d|% 6d|%6.3d|\n", 0, 0U, 0, 12, 12, 12, 12);
  printf("|%*.*s|%*d|%.*s|\n", 6, 3, "abcdef", -5, 9, -2, "xyz");
  printf("|%hhd|%hhu|%hd|%hu|%ld|%lu|%lld|%llu|%jd|%zu|%td|\n",
         300, -1, 70000, -1, -5L, 5UL, -9LL, 9ULL, (intmax_t)-1, (size_t)42, (ptrdiff_t)-7);

  /* Floating-point half-to-even rounding ties and %f/%F/%e/%E/%g/%G/%a/%A. */
  printf("|%.1f|%.1f|%.0f|%.0f|\n", 0.25, 0.75, 0.5, 1.5);
  printf("|%#.0f|%#.0e|%#.0g|%#.0a|%#a|\n", 1.0, 1.0, 1.0, 1.0, 0.0);
  printf("|%.2g|%.2g|%g|%#g|%.0g|%.0g|\n", 99.9, 99.4, -0.0, 1.0, 0.0, 0.00001);
  printf("|%.0a|%.1a|%.0a|%.0a|%a|%.1a|%.12a|\n",
         1.999, 1.999, 1.5, 2.5, 0x1p-1025, 0x1.8p-1023, 0x1.fffffffffffffp-1023);
  printf("|%010a|%#010a|%08f|%08F|%+-8f|\n",
         1.0, 1.0, 1.0 / 0.0, -1.0 / 0.0, 1.0 / 0.0);
  printf("|%.30f|%.20e|%.3A|\n", 0.1, 123456.789, 1.999);
  return 0;
}
