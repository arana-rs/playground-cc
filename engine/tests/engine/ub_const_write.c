int main(void) {
  const int c = 1;
  int *p = (int *)&c;
  *p = 2;
  return 0;
}
