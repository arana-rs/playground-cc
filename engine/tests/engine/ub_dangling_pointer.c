int main(void) {
  int *p;
  for (int i = 0; i < 1; i++) {
    int local = 5;
    p = &local;
  }
  return *p;
}
