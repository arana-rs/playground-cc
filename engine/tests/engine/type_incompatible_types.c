int main(void) {
  int x = 1;
  int *p = &x;
  double *q = p;
  return q == 0;
}
