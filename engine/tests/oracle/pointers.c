#include <stddef.h>
#include <stdio.h>

static int gx = 10;
static int gy = 20;
static int *gp = &gx;

static int sum_range(const int *begin, const int *end) {
  int total = 0;
  for (const int *p = begin; p < end; p++) total += *p;
  return total;
}

int main(void) {
  int arr[5] = {2, 4, 6, 8, 10};
  int *p = arr + 1;
  int *end = arr + 5;
  void *vp = p;
  int *back = vp;
  void *np = NULL;
  const int *cp = &gx;

  *gp = 15;
  printf("%d %d %d %d\n", *p, *back, *cp, gy);
  printf("[%p][%8p][%-8p]\n", np, NULL, (void *)0);

  p += 2;
  ptrdiff_t diff = end - p;
  int v1 = *p++;
  int v2 = *--p;
  printf("%td %d %d\n", diff, v1, v2);
  printf("%d %d %d %d\n", p == back + 2, p != arr, arr < end, p >= arr + 3);
  printf("sum=%d\n", sum_range(arr, end));

  int x = 42;
  int *orig = &x;
  int *copy = NULL;
  unsigned char *sp = (unsigned char *)&orig;
  unsigned char *dp = (unsigned char *)&copy;
  for (size_t i = 0; i < sizeof(orig); i++) dp[i] = sp[i];
  printf("copied=%d same=%d\n", *copy, copy == orig);

  const int ci = 7;
  const int *pci = &ci;
  int const *pci2 = pci;
  int z = *pci2;
  printf("%d %d %d\n", z, !np, !p);
  return (int)(end - arr);
}
