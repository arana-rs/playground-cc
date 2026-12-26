int add(int a, int b) {
  return a + b;
}

int main(void) {
  int (*wrong)(int) = (int (*)(int))add;
  return wrong(5);
}
