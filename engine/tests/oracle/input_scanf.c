#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

int main(void) {
  signed char sc = 0;
  unsigned char uc = 0;
  short sh = 0;
  unsigned short ush = 0;
  int d = 0, i1 = 0, i2 = 0, i3 = 0;
  unsigned int u = 0, o = 0, x = 0, X = 0;
  long l = 0;
  unsigned long ul = 0;
  long long ll = 0;
  unsigned long long ull = 0;
  size_t z = 0;
  intmax_t j = 0;
  ptrdiff_t t = 0;
  int r1 = scanf("%hhd %hhu %hd %hu %d %i %i %i %u %o %x %X",
                 &sc, &uc, &sh, &ush, &d, &i1, &i2, &i3, &u, &o, &x, &X);
  int r2 = scanf("%ld %lu %lld %llu %zu %jd %td", &l, &ul, &ll, &ull, &z, &j, &t);
  printf("r1=%d %d %u %d %u %d %d %d %d %u %u %x %x\n",
         r1, sc, uc, sh, ush, d, i1, i2, i3, u, o, x, X);
  printf("r2=%d %ld %lu %lld %llu %zu %jd %td\n", r2, l, ul, ll, ull, z, j, t);

  float f1 = 0.0f, f2 = 0.0f;
  double d1 = 0.0, d2 = 0.0, d3 = 0.0, d4 = 0.0;
  int r3 = scanf("%f %e %lf %lg %la %lF", &f1, &f2, &d1, &d2, &d3, &d4);
  printf("r3=%d %.2f %.2f %.4f %.2f %.2f %.0f\n", r3, f1, f2, d1, d2, d3, d4);

  char w[16] = "", set1[16] = "", set2[16] = "", c3[4] = "   ", tail = '?';
  int a = 0;
  int r4 = scanf("%*d %4s %[a-c] %[^%\n ] %%%3c%d%c", w, set1, set2, c3, &a, &tail);
  c3[3] = '\0';
  printf("r4=%d w=%s s1=%s s2=%s c3=%s a=%d tail=%c\n", r4, w, set1, set2, c3, a, tail);

  unsigned int pref = 99u;
  char pc = '?';
  double df = -1.0;
  char dc = '?';
  int r5 = scanf(" %x%c %lf%c", &pref, &pc, &df, &dc);
  printf("r5=%d pref=%u pc=%c df=%.0f dc=%c\n", r5, pref, pc, df, dc);

  int miss = 77;
  int r6 = scanf(" %d", &miss);
  char rest[16] = "";
  int r7 = scanf("%15s", rest);
  int r8 = scanf("%d", &miss);
  printf("r6=%d miss=%d r7=%d rest=%s r8=%d\n", r6, miss, r7, rest, r8 == EOF);
  return 0;
}
