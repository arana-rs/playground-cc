#include <stdio.h>

static int g_zero[4];
static int g_mat[2][3] = {{1, 2, 3}, {4}};
static char g_word[] = "hi";
static const int g_ro[3] = {10, 20, 30};

static int sum_row(const int row[], int len) {
  int total = 0;
  for (int i = 0; i < len; i++) total += row[i];
  return total;
}

int main(void) {
  int a[5] = {10, 20};
  int b[] = {1, 2, 3, 4};
  int cube[2][2][2] = {{{1}, {2, 3}}, {{4}, {5}}};
  char s1[] = "abc";
  char s2[6] = "xy";
  char s3[3] = "xyz";

  printf("%d %d %d %d %d\n", g_zero[0], g_zero[3], g_mat[1][0], g_mat[1][1], g_ro[2]);
  printf("%zu %zu %zu %zu\n", sizeof(a), sizeof(b), sizeof(cube), sizeof(g_word));
  printf("%d %d %d %d\n", sum_row(a, 5), sum_row(g_mat[0], 3), cube[0][1][1], cube[1][0][1]);
  printf("%s|%s|%c%c%c\n", s1, s2, s3[0], s3[1], s3[2]);
  printf("%d %d %d\n", (int)s1[3], (int)s2[2], (int)s2[5]);

  int *decayed = a;
  printf("%zu %d %d\n", sizeof(decayed), decayed[1], 1[decayed]);
  return g_mat[0][2] + b[3];
}
