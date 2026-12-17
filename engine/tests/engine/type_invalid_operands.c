int main(void) {
  int x = 1;
  int *p = &x;
  return (p + p) != 0;
}
