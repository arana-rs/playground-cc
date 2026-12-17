/** The program the editor starts with (design/frontend.md#saving-the-code). */
export const STARTER_PROGRAM = `#include <float.h>
#include <limits.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#define BITS 4

const double PI = 3.141592653589793;

static uint32_t next_bit(void) {
  static uint32_t bit = 1U;
  uint32_t current = bit;
  bit <<= 1;
  return current;
}

int main(void) {
  printf("Hello, world!\\n");

  const size_t double_bits = sizeof(double) * CHAR_BIT;
  const float pi_f = (float)PI;
  printf("double (%zu bits, %d digits): %.8f | float: %.8f\\n",
         double_bits, DBL_DIG, PI, pi_f);

  uint32_t mask = 0U;
  for (int i = 0; i < BITS; i++) {
    mask |= next_bit();
  }
  bool ready = (mask & 0x0fU) == 0x0fU;
  printf("mask: %#04x (ready: %d)\\n", mask, ready);
  return 0;
}
`;
